import { readFile, realpath } from "node:fs/promises";
import { resolve, basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { readPortableInput, normalizePortable, resolvePortableDependencies } from "./burbot/portable.mjs";
import { BurbotApi } from "./burbot/mapper-api.mjs";
import { connectFundPilot, inspectFundPilotProject, inspectFundPilotRecruitments } from "./fundpilot/browser.mjs";
import { buildPlan } from "./migration/planner.mjs";
import { migrate, writeReports } from "./migration/run.mjs";
import { Files, MiB } from "./migration/files.mjs";
import { FirefoxFiles } from "./migration/firefox-files.mjs";
import { loadRegistry } from "./migration/registry.mjs";
import { readMapFile } from "./migration/identity-map.mjs";
import { readProjectMap } from "./migration/project-recovery.mjs";
import { formatMigrationReview } from "./migration/review-links.mjs";
import { diagnostic, MigrationError, webUrl, writePrivate } from "./migration/support.mjs";

const usage = `Usage: npm start -- [--input PATH] [--mode plan|reconcile|apply|verify|resume]
       npm start -- --inspect-project-owner ID [--headed] [--verbose] [--out DIR]
       npm start -- --inspect-recruitments [--headed] [--verbose] [--out DIR]

The default mode is plan. A single supported export in the input directory is selected automatically.

  --input-dir DIR      Default imports/
  --auth PATH          Default .auth/fundpilot.json
  --data DIR           Default migration-data/
  --downloads DIR      Default downloads/
  --out DIR            Default migration-output/
  --local-files DIR    Directory of original files for download recovery
  --file-origin URL    Burbot loopback origin, default BURBOT_MAPPER_URL or http://127.0.0.1:8765
  --base-url URL       Default FUNDPILOT_URL or https://fundpilot.pl
  --namespace NAME     Identity namespace, default workspace
  --operator-map PATH  JSON object of Portable operator keys to confirmed FundPilot ID strings
  --project-map PATH   JSON array of explicitly confirmed project and main-operator associations (read-only modes)
  --map-file PATH      Burbot–FundPilot identity map for verified reuse and enrichment
  --map-output PATH    Updated map path (default map-file.updated.json in --out)
  --funding-rate-policy strict|maximum-conditional  Default strict; highest source rate with conditional note
  --inspect-project-owner ID  Inspect one saved project with a read-only session
  --inspect-recruitments  Diagnose recruitment listing without migration
  --headed              Display Chromium during any mode (default: headless)
  --verbose             Print detailed safe operation, browser, and catalogue progress to stderr
  --confirm-production  Explicit authorization for apply/resume on fundpilot.pl
`;

const fixtures = new Set(["arleg-fixture", "grant-r16", "round-r16", "round-demo"]);

// Bounded operational metadata only. Never log HTML, headers, cookies, tokens,
// request bodies, raw Playwright errors or document contents.
function createProgressLogger(verbose) {
  if (!verbose) return () => {};
  const safe = (value, limit = 110) =>
    String(value ?? "").replace(/[\x00-\x1f\x7f-\x9f]/gu, " ")
      .replace(/[^\p{L}\p{N}_.:\/@-]/gu, "_").slice(0, limit);
  const fields = ["index", "total", "rowPosition", "roundId", "entityType", "key", "status",
    "targetId", "code", "method", "visibleActions", "titleMatches", "closestTitleMatches",
    "roundIdPresent", "expectedRows", "restoredRows", "positionMatches", "via", "headless"];
  return (event) => {
    const attrs = fields.filter((name) => event[name] !== undefined && event[name] !== null)
      .map((name) => name + "=" + safe(event[name])).join(" ");
    console.error(new Date().toISOString() + " [" + safe(event.phase, 30) + "/" +
      safe(event.action, 48) + "]" + (attrs ? " " + attrs : ""));
  };
}

function authorizeWrite(document, path, target, readOnly, confirmed) {
  const host = target.hostname.replace(/\.$/u, "");
  const production = host === "fundpilot.pl" || host.endsWith(".fundpilot.pl");
  if (production && !readOnly) {
    if (document.synthetic === true || document.fixture === true ||
        /^(?:burbot-portable-smoke-test|synthetic-workspace)\.json$/iu.test(basename(path)) ||
        document.objects.some((object) => fixtures.has(object?.key))) {
      throw new MigrationError("SYNTHETIC_PRODUCTION_INPUT", "The synthetic fixture is restricted to an isolated FundPilot instance.");
    }
    if (!confirmed) throw new MigrationError("PRODUCTION_WRITE_NOT_CONFIRMED", "Use --confirm-production to explicitly authorize an apply or resume against fundpilot.pl.");
  }
  return production;
}

function configuredInt(name, fallback, min, max) {
  const value = Number(process.env[name] || fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new MigrationError("INVALID_CONFIGURATION", `${name} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

async function readOperatorMap(path) {
  if (!path) return new Map();
  try {
    const value = JSON.parse(await readFile(path, "utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const entries = Object.entries(value);
      if (entries.every(([key, id]) => key.trim() && typeof id === "string" && /^[1-9]\d{0,19}$/u.test(id))) {
        return new Map(entries);
      }
    }
  } catch {
    // Keep source keys and input file paths out of configuration errors.
  }
  throw new MigrationError("INVALID_OPERATOR_MAP", "Use a JSON object mapping stable operator keys to positive FundPilot ID strings.");
}

async function runProjectInspection(options, origin, output, progress) {
  const projectId = options["inspect-project-owner"];
  if (!/^[1-9]\d{0,19}$/u.test(projectId)) {
    throw new MigrationError("INVALID_PROJECT_ID", "Specify a positive FundPilot project ID.");
  }
  if (options.mode !== "plan" || options["confirm-production"]) {
    throw new MigrationError("INSPECTION_READ_ONLY", "Run project inspection independently of migration modes.");
  }
  let report;
  progress({ phase: "inspection", action: "PROJECT_START", roundId: projectId });
  try {
    report = await inspectFundPilotProject({
      baseUrl: origin, authPath: options.auth, projectId, headed: options.headed, onProgress: progress,
    });
  } catch (error) {
    report = { version: 1, projectId, result: "PROJECT_INSPECTION_FAILED",
      problem: diagnostic(error, "Could not inspect the saved FundPilot project.") };
  }
  progress({ phase: "inspection", action: "PROJECT_DONE", roundId: projectId, status: report.result });
  const filename = `project-owner-${projectId}.json`;
  await writeReports(output, { [filename]: report });
  const operators = report.operatorIds?.length ? " | FundPilot operators " + report.operatorIds.join(", ") : "";
  console.log(`Project ${projectId} | ${report.result}${operators}`);
  if (report.problem) console.log(report.problem.code + " " + report.problem.message);
  if (report.result === "PROJECT_OWNER_UNCONFIRMED") {
    console.log("The saved project was found. The inspected page and responses did not establish its owner.");
  }
  console.log("Project ownership report  " + join(output, filename));
  if (report.result !== "PROJECT_OWNER_CONFIRMED") process.exitCode = report.problem ? 1 : 2;
}

async function runRecruitmentInspection(options, origin, output, progress) {
  if (options.mode !== "plan" || options["confirm-production"] ||
      options["inspect-project-owner"] !== undefined) {
    throw new MigrationError("INSPECTION_READ_ONLY", "Run recruitment inspection independently of migration and project inspection.");
  }
  let report;
  progress({ phase: "inspection", action: "RECRUITMENT_START" });
  try {
    report = await inspectFundPilotRecruitments({
      baseUrl: origin, authPath: options.auth, headed: options.headed, onProgress: progress,
    });
  } catch (error) {
    report = { version: 1, result: "RECRUITMENT_INSPECTION_FAILED",
      problem: diagnostic(error, "Could not inspect the recruitment catalogue.") };
  }
  progress({ phase: "inspection", action: "RECRUITMENT_DONE", status: report.result,
    total: report.total, code: report.errorType ?? report.problem?.code });
  const filename = "recruitment-catalogue.json";
  await writeReports(output, { [filename]: report });
  console.log("Recruitment catalogue | " + report.result +
    (report.total !== undefined ? " | entries " + report.total : ""));
  if (report.stage) console.log("Failed stage  " + report.stage + " | " + report.errorType);
  if (report.problem) console.log(report.problem.code + " " + report.problem.message);
  console.log("Report  " + join(output, filename));
  if (report.result !== "RECRUITMENT_CATALOGUE_CONFIRMED") process.exitCode = report.problem ? 1 : 2;
}

async function main() {
  let options;
  try {
    ({ values: options } = parseArgs({ options: {
      input: { type: "string" }, "input-dir": { type: "string", default: "imports" },
      mode: { type: "string", default: "plan" }, help: { type: "boolean" },
      auth: { type: "string", default: ".auth/fundpilot.json" },
      data: { type: "string", default: "migration-data" },
      downloads: { type: "string", default: "downloads" },
      out: { type: "string", default: "migration-output" },
      "local-files": { type: "string" }, "file-origin": { type: "string" },
      "base-url": { type: "string", default: process.env.FUNDPILOT_URL || "https://fundpilot.pl" },
      namespace: { type: "string", default: "workspace" },
      "operator-map": { type: "string" },
      "project-map": { type: "string" },
      "map-file": { type: "string" },
      "map-output": { type: "string" },
      "funding-rate-policy": { type: "string", default: "strict" },
      "inspect-project-owner": { type: "string" },
      "inspect-recruitments": { type: "boolean" },
      headed: { type: "boolean" },
      verbose: { type: "boolean" },
      "confirm-production": { type: "boolean" },
    } }));
  } catch {
    throw new MigrationError("INVALID_OPTIONS", "Invalid migration options. Run with --help for usage.");
  }
  if (options.help) {
    console.log(usage);
    return;
  }
  if (!["plan", "reconcile", "apply", "resume", "verify"].includes(options.mode)) {
    throw new MigrationError("INVALID_MODE", "Choose plan, reconcile, apply, verify or resume.");
  }
  if (!["strict", "maximum-conditional"].includes(options["funding-rate-policy"])) {
    throw new MigrationError("INVALID_FUNDING_RATE_POLICY", "Choose strict or maximum-conditional.");
  }
  const target = webUrl(options["base-url"]);
  if (!target || target.pathname !== "/" || target.search || target.hash) {
    throw new MigrationError("INVALID_TARGET", "Set FUNDPILOT_URL to the FundPilot origin.");
  }
  const output = resolve(options.out);
  const progress = createProgressLogger(options.verbose);
  if (options["inspect-recruitments"]) return runRecruitmentInspection(options, target.origin, output, progress);
  if (options["inspect-project-owner"] !== undefined)
    return runProjectInspection(options, target.origin, output, progress);
  const readOnly = ["plan", "reconcile", "verify"].includes(options.mode);
  if (options["map-output"] !== undefined && !options["map-file"]) {
    throw new MigrationError("INVALID_MAP_OUTPUT", "Use --map-output with --map-file.");
  }
  if (!readOnly && options["project-map"] !== undefined) {
    throw new MigrationError("INVALID_PROJECT_MAP", "Confirm project mappings in a read-only run before resuming.");
  }
  if (!/^[\w.-]{1,100}$/u.test(options.namespace)) {
    throw new MigrationError("INVALID_NAMESPACE", "Choose a short namespace using letters, numbers, dots, underscores or dashes.");
  }
  const input = await readPortableInput(options.input, options["input-dir"]);
  if (dirname(await realpath(input.path)) === await realpath(output).catch(() => output)) {
    throw new MigrationError("OUTPUT_OVERLAP", "Choose an output directory separate from the input export.");
  }
  const production = authorizeWrite(input.document, input.path, target, readOnly, options["confirm-production"]);
  const operatorMap = await readOperatorMap(options["operator-map"]);
  const projectMap = await readProjectMap(options["project-map"]);
  const uploadLimit = configuredInt("FUNDPILOT_UPLOAD_MAX_MIB", 25, 1, production ? 25 : 100) * MiB;
  const burbot = new BurbotApi({ url: options["file-origin"] || process.env.BURBOT_MAPPER_URL || undefined,
    token: process.env.BURBOT_MAPPER_TOKEN });
  const firefox = new FirefoxFiles(process.env.MAPPER_FIREFOX_ORIGINS);
  const files = new Files({ directory: options.downloads, localDirectory: options["local-files"], burbot, firefox,
    maxBytes: configuredInt("MAPPER_DOWNLOAD_MAX_MIB", 100, 1, 100) * MiB,
    timeoutMs: configuredInt("MAPPER_FILE_TIMEOUT_MS", 30_000, 250, 300_000) });
  progress({ phase: "migration", action: "INPUT_LOADED", status: options.mode });
  const { recovered, issues } = await resolvePortableDependencies(input.document, burbot);
  if (recovered.length) authorizeWrite({ objects: recovered }, input.path, target, readOnly, options["confirm-production"]);
  const model = normalizePortable(input.document, { file: input.path, fingerprint: input.fingerprint, recovered, issues });
  const { plan } = buildPlan(model);
  const mapPath = options["map-file"];
  const mapFile = mapPath === undefined ? undefined : await readMapFile(mapPath, {
    origin: target.origin, namespace: options.namespace, plan, sourceFingerprint: input.fingerprint,
  });
  const mapOutput = mapFile && resolve(options["map-output"] ?? join(output, "map-file.updated.json"));
  if (mapOutput) {
    const resolvePath = (path) => realpath(path).catch(() => resolve(path));
    const destination = await resolvePath(mapOutput);
    const inputs = await Promise.all([input.path, mapPath, options.auth].map(resolvePath));
    if (inputs.includes(destination) || inputs.includes(mapOutput)) {
      throw new MigrationError("MAP_OUTPUT_OVERLAP", "Choose an updated map path separate from the input map, export and session file.");
    }
  }
  let browser;
  let registry;
  let reports;
  let connectionProblem;
  try {
    registry = await loadRegistry(options.data, JSON.stringify([target.origin, options.namespace]));
    try {
      browser = await connectFundPilot({ baseUrl: target.origin, authPath: options.auth,
        readOnly, browserOptions: { headless: !options.headed }, onProgress: progress });
    }
    catch (error) { connectionProblem = diagnostic(error, "The FundPilot connection could not be opened."); }
    const offline = mapFile ? connectionProblem : undefined;
    const remote = browser?.remote ?? { lookup: async () => ({ status: "LOOKUP_FAILED", problem: connectionProblem }) };
    reports = await migrate({ plan, remote, registry, mode: options.mode, files, uploadLimit,
      operatorMap, projectMap, mapFile, offline, fundingRatePolicy: options["funding-rate-policy"],
      baseUrl: target.origin, onProgress: progress });
    if (connectionProblem && !(offline && options.mode === "plan")) reports["summary.json"].error = connectionProblem;
    if (mapOutput) {
      const updated = reports["map-file.updated.json"];
      delete reports["map-file.updated.json"];
      await writePrivate(mapOutput, JSON.stringify(updated, null, 2) + "\n");
    }
    await writeReports(output, reports);
    progress({ phase: "migration", action: "REPORTS_WRITTEN" });
  } catch (error) {
    const problem = diagnostic(error, "The migration could not finish. Check directory access and the FundPilot connection.");
    if (!reports && problem.code !== "REGISTRY_BUSY") await writeReports(output, {
      "summary.json": { version: 1, mode: options.mode, source: plan.source, error: problem },
      "plan.json": plan, "conflicts.json": { source: plan.blockingIssues, error: problem },
      "reconciliation.json": [], "execution.json": [], "verification.json": [],
      "issues.json": { version: 1, source: plan.source, sourceIssues: plan.blockingIssues, error: problem },
      "effective-recruitments.json": { version: 1, source: plan.source, recruitments: plan.effectiveRecruitments ?? [] },
      "mapping-losses.json": { version: 1, source: plan.source, unplaced: plan.inheritanceLosses ?? [], error: problem },
    }).catch(() => {});
    throw new MigrationError(problem.code, problem.message);
  } finally {
    try { await Promise.all([browser?.close(), firefox.close()]); } finally { registry?.close(); }
  }
  const { counts, verified, operations, totalBurbotEntities, fileFailures, fileCounts, entities,
    mappingCounts, reviewCounts, reviewDetails, projectReconciliation, writeBlocker, mapFile: mapSummary } = reports["summary.json"];
  const printableInput = basename(input.path).replace(/[\x00-\x1f\x7f-\x9f]/gu, " ");
  console.log("BURBOT → FUNDPILOT MIGRATION\n");
  console.log(`Input ${printableInput} | ${options.mode} | ${totalBurbotEntities} objects | ${operations} operations`);
  console.log(`Recovered parent identities ${recovered.length} | verified operations ${verified}`);
  console.log(`Mapping  Full ${mappingCounts.FULL} | Partial ${mappingCounts.PARTIAL} | Blocked ${mappingCounts.BLOCKED} | Waiting ${counts.WAITING}`);
  console.log(`Direct review  Identity ${reviewCounts.identity} | Financing ${reviewCounts.financing}` +
    ` | Geography ${reviewCounts.geography} | Documents ${reviewCounts.documents}`);
  console.log(`Proposed financing rates ${reviewDetails.representativeRates} | Confirmed TERYT areas ${reviewDetails.confirmedTerytAreas}` +
    ` | Geography scopes retained ${reviewDetails.unsupportedGeographyScopes}`);
  if (mapSummary) {
    if (mapSummary.offline) console.log("Offline | Map entries still require live verification.");
    if (mapSummary.sourceChanged) console.log("The export differs from the original map snapshot. Current references were checked.");
    for (const [label, { mapped, createIfMissing }] of Object.entries(mapSummary.seed)) {
      console.log(`Input map ${label}  Mapped ${mapped} | Create if missing ${createIfMissing}`);
    }
    console.log(`Map results  Reused ${mapSummary.reused} | Updated ${mapSummary.updated} | Created ${mapSummary.created}` +
      ` | Stale ${mapSummary.staleMappings} | Pending ${mapSummary.pendingWrites}`);
    console.log("Updated identity map  " + mapOutput);
  }
  for (const [status, count] of Object.entries(counts)) if (count) console.log(status + " " + count);
  for (const [type, label] of [["OPERATOR", "Operators"], ["OPERATOR_PROJECT", "Projects"], ["RECRUITMENT", "Recruitments"]]) {
    const group = entities[type] ?? {};
    console.log(`${label}  Existing ${(group.EXISTS ?? 0) + (group.UNCHANGED ?? 0) + (group.VERIFIED ?? 0)}` +
      ` | New ${group.NEW ?? 0} | Created ${group.CREATED ?? 0} | Ambiguous ${group.AMBIGUOUS ?? 0}`);
  }
  const { projects, recruitments, pendingWrites } = projectReconciliation;
  console.log(`Project verification  Existing and verified ${projects.EXISTING_VERIFIED ?? 0}` +
    ` | Created and verified ${projects.CREATED_VERIFIED ?? 0} | Ownership unconfirmed ${projects.EXISTING_OWNER_UNCONFIRMED ?? 0}` +
    ` | Previous write outcome unknown ${projects.WRITE_OUTCOME_UNKNOWN ?? 0} | Conflicting ownership ${projects.OWNER_MISMATCH ?? 0}` +
    ` | Missing ${projects.MISSING ?? 0} | Pending writes ${pendingWrites.length}`);
  console.log(`Recruitment readiness  Ready after parent recovery ${recruitments.READY_AFTER_PARENT_RECOVERY ?? 0}` +
    ` | Waiting for project verification ${recruitments.WAITING_FOR_PROJECT_VERIFICATION ?? 0}` +
    ` | Blocked by ownership mismatch ${recruitments.BLOCKED_OWNERSHIP_MISMATCH ?? 0}`);
  if (writeBlocker) console.log(writeBlocker.code + " " + writeBlocker.message);
  console.log(`Files  Burbot SQLite ${fileCounts.BURBOT_SQLITE} | Remote URLs ${fileCounts.REMOTE_URL} | Cache ${fileCounts.CACHE}` +
    ` | Firefox ${fileCounts.FIREFOX} | Local recovery ${fileCounts.LOCAL_RECOVERY} | Requiring review ${fileFailures}`);
  if (connectionProblem) console.log(`${connectionProblem.code} ${connectionProblem.message}`);
  const review = formatMigrationReview(reports, { baseUrl: options["base-url"] });
  if (review) console.log(review);
  else console.log("No actionable issues or unmapped fields.");
  console.log("Complete issue list  " + resolve(output, "issues.json"));
  if (options.mode === "reconcile" && pendingWrites.length) {
    console.log("Unconfirmed project mappings for review  " + resolve(output, "project-map.review.json"));
  }
  console.log("Mapping losses and inherited values  mapping-losses.json | effective-recruitments.json");
  const mapUnresolved = projectMap.size && [...projectMap].some(([key, { targetProjectId }]) =>
    !reports["reconciliation.json"].some((row) => row.sourceObjectId === key && row.projectVerification?.ownershipConfirmed &&
      row.target?.id === targetProjectId));
  if (connectionProblem && !(options.mode === "plan" && mapSummary?.offline)) process.exitCode = 1;
  else if (writeBlocker || mapUnresolved || counts.FAILED ||
      (options.mode !== "plan" && (pendingWrites.length || mapSummary?.pendingWrites || mapSummary?.conflicts)) ||
      options.mode === "verify" && (counts.BLOCKED || counts.AMBIGUOUS || counts.UPDATE_AVAILABLE)) {
    process.exitCode = 2;
  }
}

main().catch((error) => {
  const { code, message } = diagnostic(error, error.message);
  console.error(code + " " + message);
  process.exitCode = 1;
});
