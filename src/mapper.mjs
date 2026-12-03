import { realpath } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { parseArgs } from "node:util";
import { readPortableInput, normalizePortable } from "./burbot/portable.mjs";
import { connectFundPilot } from "./fundpilot/browser.mjs";
import { buildPlan } from "./migration/planner.mjs";
import { migrate, writeReports } from "./migration/run.mjs";
import { Files } from "./migration/files.mjs";
import { loadRegistry } from "./migration/registry.mjs";
import { diagnostic, MigrationError, webUrl } from "./migration/support.mjs";

const usage = `Usage: npm start -- [--input PATH] [--mode plan|apply|verify|resume]

The default mode is plan. A single supported export in the input directory is selected automatically.

  --input-dir DIR      Default imports/
  --auth PATH          Default .auth/fundpilot.json
  --data DIR           Default migration-data/
  --downloads DIR      Default downloads/
  --out DIR            Default migration-output/
  --local-files DIR    Directory of original files for download recovery
  --file-origin URL    Reachable origin of the Burbot loopback file service
  --base-url URL       Default FUNDPILOT_URL or https://fundpilot.pl
  --namespace NAME     Identity namespace, default workspace
  --confirm-production  Explicitly authorize apply/resume against https://fundpilot.pl
`;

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
      "confirm-production": { type: "boolean", default: false },
    } }));
  } catch {
    throw new MigrationError("INVALID_OPTIONS", "Invalid migration options. Run with --help for usage.");
  }
  if (options.help) {
    console.log(usage);
    return;
  }
  if (!["plan", "apply", "resume", "verify"].includes(options.mode)) {
    throw new MigrationError("INVALID_MODE", "Choose plan, apply, verify or resume.");
  }
  if (!/^[\w.-]{1,100}$/u.test(options.namespace)) {
    throw new MigrationError("INVALID_NAMESPACE", "Choose a short namespace using letters, numbers, dots, underscores or dashes.");
  }
  const input = await readPortableInput(options.input, options["input-dir"]);
  const output = resolve(options.out);
  if (dirname(await realpath(input.path)) === await realpath(output).catch(() => output)) {
    throw new MigrationError("OUTPUT_OVERLAP", "Choose an output directory separate from the input export.");
  }
  const model = normalizePortable(input.document, { file: input.path, fingerprint: input.fingerprint });
  const { plan } = buildPlan(model);
  const readOnly = ["plan", "verify"].includes(options.mode);
  let browser;
  let registry;
  let reports;
  try {
    const origin = webUrl(options["base-url"])?.origin;
    if (!origin) throw new MigrationError("INVALID_TARGET", "Set a valid FundPilot HTTP(S) origin.");
    if (!readOnly && origin === "https://fundpilot.pl") {
      // The public smoke-test export is synthetic, and must never create
      // operator/project/recruitment records in the live FundPilot.
      const fixtureIds = new Set(["arleg-fixture", "grant-r16", "round-r16"]);
      if (plan.operations.some((operation) => fixtureIds.has(operation.sourceObjectId))) {
        throw new MigrationError("SYNTHETIC_PRODUCTION_INPUT",
          "The bundled smoke-test data cannot be written to production FundPilot. Use an isolated test instance.");
      }
      if (!options["confirm-production"]) {
        throw new MigrationError("PRODUCTION_WRITE_NOT_CONFIRMED",
          "Apply/resume against https://fundpilot.pl requires --confirm-production. Verify the input and target first.");
      }
    }
    registry = await loadRegistry(options.data, JSON.stringify([origin, options.namespace]));
    browser = await connectFundPilot({ baseUrl: options["base-url"], authPath: options.auth, readOnly });
    reports = await migrate({ plan, remote: browser.remote, registry, mode: options.mode,
      files: new Files({ directory: options.downloads, localDirectory: options["local-files"],
        fileOrigin: options["file-origin"] }) });
    await writeReports(output, reports);
  } catch (error) {
    const problem = diagnostic(error, "The migration could not finish. Check directory access and the FundPilot connection.");
    if (!reports && problem.code !== "REGISTRY_BUSY") await writeReports(output, {
      "summary.json": { version: 1, mode: options.mode, source: plan.source, error: problem },
      "plan.json": plan, "conflicts.json": { source: plan.blockingIssues, error: problem },
      "reconciliation.json": [], "execution.json": [], "verification.json": [],
    }).catch(() => {});
    throw new MigrationError(problem.code, problem.message);
  } finally {
    try { await browser?.close(); } finally { registry?.close(); }
  }
  const { counts, verified, fileFailures, unsupportedFields, operations } = reports["summary.json"];
  console.log("FundPilot " + options.mode + " completed for " + operations + " operations.");
  for (const [status, count] of Object.entries(counts)) if (count) console.log(status + " " + count);
  console.log("Verified " + verified + ", file failures " + fileFailures +
    ", retained unsupported fields " + unsupportedFields + ". Six reports written.");
  if (counts.FAILED || (options.mode === "verify" && (counts.BLOCKED || counts.AMBIGUOUS || counts.UPDATE_AVAILABLE))) {
    process.exitCode = 2;
  }
}

main().catch((error) => {
  const { code, message } = diagnostic(error, error.message);
  console.error(code + " " + message);
  process.exitCode = 1;
});
