import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { serveFundPilot } from "./fundpilot-fixture.mjs";
import { loadRegistry } from "../src/migration/registry.mjs";
import { sha256 } from "../src/migration/support.mjs";

const exec = promisify(execFile);
const cwd = fileURLToPath(new URL("../", import.meta.url));
const compose = process.env.MAPPER_TEST_COMPOSE === "1";
const input = () => readFile(join(cwd, "test/fixtures/portable-workspace.json"), "utf8").then(JSON.parse);
const fileId = "a8e04bf5-ef6c-4a43-b433-57808b183b79";
const token = "mapper-browser-fixture-access-token";

async function sqliteFiles(t, directory) {
  const db = new DatabaseSync(join(directory, "burbot.sqlite"));
  const bytes = Buffer.from("%PDF-1.4\n% synthetic template\n%%EOF\n");
  db.exec("CREATE TABLE local_file_blobs (file_id TEXT PRIMARY KEY, content BLOB)");
  db.prepare("INSERT INTO local_file_blobs VALUES (?, ?)").run(fileId, bytes);
  const find = db.prepare("SELECT content FROM local_file_blobs WHERE file_id=?");
  let downloads = 0;
  const server = createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/api/mapper/files/" + fileId) return res.writeHead(404).end();
    if (req.headers.authorization !== "Bearer " + token) return res.writeHead(401).end();
    const row = find.get(fileId);
    if (!row) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { code: "BURBOT_FILE_NOT_FOUND" } }));
    }
    downloads++;
    res.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": row.content.byteLength,
      "X-Burbot-File-Type": "PDF", "X-Burbot-Sha256": sha256(row.content) });
    res.end(row.content);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    db.close();
  });
  return { origin: "http://127.0.0.1:" + server.address().port, downloads: () => downloads,
    remove: () => db.prepare("DELETE FROM local_file_blobs WHERE file_id=?").run(fileId) };
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "mapper-ui-"));
  const file = join(directory, "imports/burbot-portable.json");
  const remote = await serveFundPilot();
  const burbot = await sqliteFiles(t, directory);
  t.after(() => remote.close());
  t.after(() => rm(directory, { recursive: true, force: true }));
  await Promise.all([".auth", "imports", "downloads", "migration-data", "migration-output"].map(
    (path) => mkdir(join(directory, path), { recursive: true }),
  ));
  const baseUrl = remote.origin;
  const auth = {
    cookies: [{ name: "fixture_only", value: "test", domain: new URL(baseUrl).hostname, path: "/",
      sameSite: "Lax", secure: false, httpOnly: true, expires: -1 }],
    origins: [],
  };
  await writeFile(join(directory, ".auth/fundpilot.json"), JSON.stringify(auth));

  async function run(mode, expectedExit = 0, explicit = true, operatorMap,
    { projectMap, mapFile, mapOutput, interruptProject, interruptDocuments, inspectProjectId, verbose = false } = {}) {
    let code = 0;
    let stderr;
    let stdout;
    const env = { ...process.env, FUNDPILOT_URL: baseUrl, MAPPER_BUILD_CONTEXT: cwd,
      BURBOT_MAPPER_URL: burbot.origin, BURBOT_MAPPER_TOKEN: token };
    const overridePath = join(directory, "imports/operator-map.json");
    const projectMapPath = join(directory, "imports/project-map.json");
    const identityMapPath = join(directory, "imports/map-file.json");
    if (operatorMap) await writeFile(overridePath, JSON.stringify(operatorMap));
    if (projectMap) await writeFile(projectMapPath, JSON.stringify(projectMap));
    if (mapFile) await writeFile(identityMapPath, JSON.stringify(mapFile));
    const container = basename(directory);
    const modeArgs = inspectProjectId ? ["--inspect-project-owner", inspectProjectId] : ["--mode", mode];
    const args = compose ? ["compose", "--project-directory", directory, "-f", join(cwd, "compose.yaml"),
      "-p", "fundpilot-mapper-ci", "run", "--rm", "--name", container, "mapper", ...modeArgs,
      ...(operatorMap ? ["--operator-map", "/input/operator-map.json"] : []),
      ...(projectMap ? ["--project-map", "/input/project-map.json"] : []),
      ...(mapFile ? ["--map-file", "/input/map-file.json"] : []),
      ...(mapOutput ? ["--map-output", "/output/" + mapOutput] : []),
      ...(explicit ? ["--input", "/input/burbot-portable.json"] : []),
      ...(verbose ? ["--verbose"] : [])] :
      ["src/mapper.mjs", ...modeArgs, "--base-url", baseUrl, "--input-dir", join(directory, "imports"),
        "--data", join(directory, "migration-data"), "--out", join(directory, "migration-output"),
        "--downloads", join(directory, "downloads"), "--auth", join(directory, ".auth/fundpilot.json"),
        ...(operatorMap ? ["--operator-map", overridePath] : []),
        ...(projectMap ? ["--project-map", projectMapPath] : []),
        ...(mapFile ? ["--map-file", identityMapPath] : []),
        ...(mapOutput ? ["--map-output", join(directory, "migration-output", mapOutput)] : []),
        ...(explicit ? ["--input", file] : []),
        ...(verbose ? ["--verbose"] : [])];
    try {
      const running = exec(compose ? "docker" : process.execPath, args, { cwd, signal: t.signal, timeout: 85_000, env });
      if (interruptProject || interruptDocuments) {
        remote.state[interruptProject ? "afterProjectCreate" : "afterDocumentSave"] = async () => {
          if (compose) await exec("docker", ["kill", container], { cwd });
          else running.child.kill("SIGKILL");
        };
      }
      ({ stdout, stderr } = await running);
    } catch (error) {
      code = error.code ?? error.signal;
      stderr = error.stderr ?? error.message;
      stdout = error.stdout;
    } finally {
      if (interruptProject) remote.state.afterProjectCreate = null;
      if (interruptDocuments) remote.state.afterDocumentSave = null;
    }
    if (interruptProject || interruptDocuments) {
      assert.equal(code, compose ? 137 : "SIGKILL", stderr);
      return;
    }
    const report = async (name) => {
      const path = join(directory, "migration-output", name + ".json");
      return JSON.parse(await readFile(path, "utf8"));
    };
    if (code !== expectedExit) {
      const details = await report(inspectProjectId ? "project-owner-" + inspectProjectId : "verification").catch(() => null);
      assert.equal(code, expectedExit, [stderr, JSON.stringify(details)].filter(Boolean).join("\n"));
    }
    if (inspectProjectId) return { stdout, report: await report("project-owner-" + inspectProjectId) };
    return { stdout, stderr, summary: await report("summary"), execution: await report("execution"),
      verification: await report("verification"), reconciliation: await report("reconciliation"), issues: await report("issues"),
      losses: await report("mapping-losses"), effective: await report("effective-recruitments"),
      ...(mapFile && { updatedMap: await report((mapOutput ?? "map-file.updated.json").replace(/\.json$/u, "")),
        mapReconciliation: await report("map-reconciliation") }),
      ...(mode === "reconcile" && { projectMapReview: await report("project-map.review") }) };
  }
  return { ...remote, run, burbot, inspect: (id, exit) => run("plan", exit, false, undefined, { inspectProjectId: id }),
    async checkpoint(id, update) {
    const registry = await loadRegistry(join(directory, "migration-data"), JSON.stringify([baseUrl, "workspace"]));
    try {
      const checkpoint = registry.get([id]);
      return update ? registry.save([id], update(checkpoint)) : checkpoint;
    } finally {
      registry.close();
    }
  }, put: (data) => {
    const attachment = data.sources.find(({ key }) => key === "attachment");
    if (attachment) attachment.url = burbot.origin + "/files/" + fileId + "/application.pdf";
    return writeFile(file, JSON.stringify(data));
  } };
}

test("verbose reconcile shows browser and per-operation progress without any writes", {
  timeout: 100_000,
}, async (t) => {
  const app = await fixture(t);
  await app.put(await input());
  const result = await app.run("reconcile", 0, true, undefined, { verbose: true });
  assert.match(result.stderr, /\[browser\/LAUNCH\] headless=true/);
  assert.match(result.stderr, /\[preflight\/START\] index=1/);
  assert.match(result.stderr, /\[preflight\/DONE\] index=1/);
  assert.match(result.stderr, /\[lookup\/START\]/);
  assert.match(result.stderr, /\[lookup\/DONE\]/);
  assert.equal(app.state.writes.length, 0);
});

test("plan, apply, verify and repeated apply through the recorded form controls", { timeout: 150_000 }, async (t) => {
  const app = await fixture(t);
  const batch = await input();
  await app.put(batch);
  const plan = await app.run("plan", 0, false);
  assert.equal(app.state.writes.length, 0);
  assert.equal(plan.summary.counts.NEW, 1);
  assert.equal(plan.summary.fileCounts.BURBOT_SQLITE, 1);
  assert.ok(plan.summary.counts.WAITING > 0);
  const first = await app.run("apply");
  assert.equal(first.summary.counts.BLOCKED, 0, JSON.stringify(first.execution));
  assert.equal(first.summary.counts.CREATED, 11);
  const [round] = app.state.rounds;
  assert.equal(round.values.programId, app.state.projects[0].id);
  assert.equal(round.values.programCode, "DEMO.06.01");
  assert.equal(round.values.operatorStatus, "active");
  assert.deepEqual(round.variants.map(({ rate }) => rate).sort(), ["60", "75"]);
  assert.ok(round.variants.some((v) => v.service === "training" && v.contribution === "monetary" && v.companyCap === "14000"));
  assert.equal(round.geo.OBEJMUJE[0].code, "0225");
  assert.equal(round.geo.WYKLUCZA[0].code, "08");
  assert.equal(round.files.length, 1);
  assert.equal(round.files[0].purpose, "form");
  assert.ok(Buffer.from(round.files[0].bytes).toString().startsWith("%PDF-1.4"));
  assert.equal(round.docs.find((d) => d.mode === "operator_template").originalFile, round.files[0].id);
  const noTemplate = round.docs.find((d) => d.mode === "without_operator_template");
  assert.equal(noTemplate.originalFile, "");
  assert.equal(noTemplate.sourceFile, round.files[0].id);
  assert.equal(noTemplate.stage, "ZGLOSZENIE");
  assert.equal(noTemplate.requirement, "conditional");
  assert.equal(noTemplate.responsibility, "client");
  assert.equal(noTemplate.signature, "not_required");
  assert.equal(noTemplate.evidence, "Karta usługi z BUR");
  const writes = app.state.writes.length;
  assert.ok(app.state.writes.every(({ action }) => ["operator", "project", "round", "conditions", "upload", "docs"].includes(action)));
  // Reuse the verified bytes from the durable cache after the source goes away.
  app.burbot.remove();
  const again = await app.run("apply");
  assert.equal(again.summary.counts.UNCHANGED, 11);
  assert.equal(again.execution.find((item) => item.entityType === "PHYSICAL_FILE").file.cached, true);
  assert.equal(app.burbot.downloads(), 1);
  assert.equal(app.state.writes.length, writes);
  assert.equal((await app.run("verify")).summary.counts.VERIFIED, 11);
  round.values.eligible = "Ręczna zmiana";
  const changed = await app.run("verify", 2);
  assert.ok(changed.verification.some((item) => item.status === "UPDATE_AVAILABLE" && item.differences.includes("eligible")));
  assert.equal(app.state.writes.length, writes);
});

test("reconcile follows the first-version modal without creating a FundPilot version", {
  timeout: 100_000,
}, async (t) => {
  const app = await fixture(t);
  const batch = await input();
  const [round, operator, project] = batch.objects;
  const operatorId = "61";
  const projectId = "62";
  const recruitmentId = "279";
  app.state.firstVersionModal = true;
  app.state.duplicateEditorAction = true;
  // Production may expose a duplicate visible action outside the selected modal.
  // Selecting the wrong one would navigate to a different saved recruitment.
  app.state.duplicateFirstVersionAction = true;
  app.state.unmarkedFirstVersionOverlay = true; // Real FundPilot overlay may have no dialog role.
  app.state.operators.push({ id: operatorId, name: operator.data.name, website: operator.data.website,
    email: operator.contacts[0].value, phone: operator.contacts[1].value });
  app.state.projects.push({ id: projectId, name: project.data.name, operatorId });
  app.state.rounds.push({ id: recruitmentId, operatorId, name: round.data.external_number,
    official: round.data.source_number, values: { programId: projectId },
    files: [], docs: [], variants: [], geo: { OBEJMUJE: [], WYKLUCZA: [] } });
  // The fake app hides the underlying search/list when ?roundId is present,
  // as the live FundPilot overlay does. Reopening that URL must never count
  // as a successful restoration of the catalogue.
  // A later, already-versioned round uses the edit action in a modal and
  // has an unrelated identically named edit button elsewhere on the page.
  app.state.rounds.push({ id: "280", operatorId, name: "Different round", versioned: true,
    official: "OTHER/2026", values: { programId: projectId },
    files: [], docs: [], variants: [], geo: { OBEJMUJE: [], WYKLUCZA: [] } });
  // Duplicate names are permitted in FundPilot. Before the fix, restoring the
  // first modal failed because getByRole('button', {name}) returned two rows.
  app.state.rounds.push({ id: "281", operatorId, name: round.data.external_number, versioned: true,
    official: "DIFFERENT/2026", values: { programId: projectId },
    files: [], docs: [], variants: [], geo: { OBEJMUJE: [], WYKLUCZA: [] } });
  await app.put(batch);
  const result = await app.run("reconcile");
  const existing = result.reconciliation.find((row) => row.entityType === "RECRUITMENT");
  assert.equal(existing.status, "EXISTS", JSON.stringify(existing));
  assert.equal(existing.target.id, recruitmentId);
  assert.equal(app.state.firstVersionOpens, 1, "only the active modal's button must open its editor");
  assert.equal(app.state.rounds.length, 3, "the namesake recruitment stays a distinct saved record");
  assert.equal(app.state.writes.length, 0, "discovery must never submit a new version");
});

test("reuses exact existing scoped entities and rejects namesake or failed discoveries", { timeout: 150_000 }, async (t) => {
  const app = await fixture(t);
  const batch = await input();
  const [round, op, project] = batch.objects;
  app.state.expandRound = true;
  app.state.hideOperatorEdit = true;
  round.financing = [];
  round.geography = [];
  round.files = [];
  const exact = { id: "61", website: op.data.website, name: op.data.name,
    email: op.contacts[0].value, phone: op.contacts[1].value };
  app.state.operators.push({ id: "60", name: "Inny operator", website: "https://another.example" }, exact);
  app.state.projects.push({ id: "62", operatorId: "61", name: project.data.name });
  app.state.rounds.push({ id: "63", operatorId: "61", name: round.data.external_number,
    official: round.data.source_number, values: { programId: "62" },
    files: [], docs: [], variants: [], geo: { OBEJMUJE: [], WYKLUCZA: [] } });
  await app.put(batch);
  const plan = await app.run("plan");
  assert.equal(plan.summary.existingFound, 3);
  assert.equal(app.state.writes.length, 0);
  assert.deepEqual(plan.reconciliation.filter((r) => r.target).map((r) => r.target.id), ["61", "62", "63"]);

  const apply = await app.run("apply");
  assert.equal(apply.summary.counts.CREATED, 0);
  assert.equal(app.state.writes.length, 0);
  app.state.operators.push({ ...exact, id: "64" });
  const blocked = await app.run("apply");
  assert.equal(blocked.summary.counts.AMBIGUOUS, 1);
  assert.equal(app.state.writes.length, 0);
  app.state.expire = true;
  const failed = await app.run("apply", 1);
  assert.equal(failed.summary.error.code, "AUTH_EXPIRED");
  assert.equal(app.state.writes.length, 0);
});

test("restart searches for a committed write whose response was lost", { timeout: 100_000 }, async (t) => {
  const app = await fixture(t);
  const batch = await input();
  batch.objects = [batch.objects[1]];
  await app.put(batch);
  app.state.loseOperatorResponse = true;
  const first = await app.run("apply", 2);
  assert.equal(first.execution[0].status, "FAILED");
  assert.equal(app.state.operators.length, 1);
  const resumed = await app.run("resume");
  assert.equal(resumed.execution[0].status, "CREATED");
  assert.equal(app.state.operators.length, 1);
  assert.equal(app.state.writes.length, 1);
  assert.equal((await app.run("verify")).verification[0].status, "VERIFIED");
  batch.objects[0].data.notes = "Informacja zmieniona po imporcie";
  await app.put(batch);
  assert.equal((await app.run("apply")).execution[0].status, "UPDATE_AVAILABLE");
  assert.equal(app.state.writes.length, 1);
});

test("a failed project lookup allows an independent operator but blocks project and round writes", {
  timeout: 100_000,
}, async (t) => {
  const app = await fixture(t);
  await app.put(await input());
  app.state.projectFailure = true;
  const result = await app.run("apply", 2);
  assert.deepEqual(app.state.writes.map((write) => write.action), ["operator"]);
  assert.equal(result.execution.find((row) => row.entityType === "OPERATOR_PROJECT").lookup.status, "LOOKUP_FAILED");
  assert.equal(result.execution.find((row) => row.entityType === "RECRUITMENT").status, "BLOCKED");
});

test("resume attaches the confirmed draft to the correct project after an interrupted creation", {
  timeout: 100_000,
}, async (t) => {
  const app = await fixture(t);
  const batch = await input();
  const [round] = batch.objects;
  delete round.financing;
  delete round.geography;
  delete round.files;
  await app.put(batch);
  app.state.loseRoundResponse = true;
  const first = await app.run("apply", 2);
  assert.equal(first.execution.find((row) => row.entityType === "RECRUITMENT").status, "FAILED");
  assert.equal(app.state.rounds.length, 1);
  assert.equal(app.state.rounds[0].values.programId, undefined);
  const resumed = await app.run("resume");
  assert.equal(resumed.execution.find((row) => row.entityType === "RECRUITMENT").status, "CREATED");
  assert.equal(app.state.rounds.length, 1);
  assert.equal(app.state.rounds[0].values.programId, app.state.projects[0].id);
  assert.equal((await app.run("verify")).summary.counts.VERIFIED, 4);
});

test("ignores global aria-current page markers but fails closed on unknown list pagination", {
  timeout: 100_000,
}, async (t) => {
  const app = await fixture(t);
  const batch = await input();
  batch.objects = batch.objects.filter((object) => object.type === "operator");
  await app.put(batch);
  const plan = await app.run("plan");
  assert.equal(plan.summary.counts.NEW, 1);
  assert.equal(plan.summary.counts.FAILED, 0);
  assert.equal(app.state.writes.length, 0);

  // The fake list now advertises numbered pages, but has no known next-page
  // action. The mapper must not conclude that the operator is absent.
  app.state.opaqueOperatorPagination = true;
  const incomplete = await app.run("plan", 2);
  assert.equal(incomplete.summary.counts.FAILED, 1);
  assert.equal(incomplete.reconciliation[0].lookup.status, "LOOKUP_FAILED");
  assert.equal(incomplete.reconciliation[0].problems[0].code, "INCOMPLETE_LOOKUP");
  assert.equal(app.state.writes.length, 0);
});

test("project 27 stays ambiguous until its selected record corroborates operator 140", { timeout: 100_000 }, async (t) => {
  const app = await fixture(t);
  const batch = await input();
  const [, operator, project] = batch.objects;
  app.state.operators.push({ id: "140", name: operator.data.name, website: operator.data.website,
    email: operator.contacts[0].value, phone: operator.contacts[1].value });
  const candidate = { id: "27", name: project.data.name };
  app.state.projects.push(candidate);
  app.state.showProjectCreateControl = true;
  await app.put(batch);
  const guarded = await app.run("apply");
  const lookup = guarded.execution.find(({ entityType }) => entityType === "OPERATOR_PROJECT");
  assert.equal(lookup.status, "AMBIGUOUS");
  assert.equal(lookup.lookup.candidates[0].url, app.origin + "/dashboard/funding/library?programId=27");
  assert.match(guarded.stdout, /programId=27/u);
  assert.match(guarded.stdout, /BLOCKED dependent operation/u);
  assert.equal(app.state.writes.length, 0);
  candidate.verifiedOperatorId = "140";
  candidate.name = "Poprzednia nazwa projektu";
  const possibleRename = await app.run("plan");
  assert.equal(possibleRename.reconciliation.find(({ entityType }) => entityType === "OPERATOR_PROJECT").status, "AMBIGUOUS");
  candidate.name = project.data.name;
  const confirmed = await app.run("plan");
  assert.equal(confirmed.reconciliation.find(({ entityType }) => entityType === "OPERATOR_PROJECT").target.id, "27");
  assert.equal(app.state.writes.length, 0);
});

const projectRow = (rows) => rows.find(({ entityType }) => entityType === "OPERATOR_PROJECT");
const roundRow = (rows) => rows.find(({ entityType }) => entityType === "RECRUITMENT");
const projectWrites = (app) => app.state.writes.filter(({ action }) => action === "project").length;
const roundWrites = (app) => app.state.writes.filter(({ action }) => action === "round").length;

function fixtureIdentityMap(app, batch, operatorId, projectId, roundId = null) {
  const [round, operator, project] = batch.objects;
  const row = (source, targetId) => ({
    sourceKey: source.key, sourceName: source.data.name ?? source.data.external_number, targetId,
    action: targetId ? "REUSE_AND_ENRICH" : "CREATE_IF_MISSING", verification: targetId ? "SNAPSHOT_ONLY" : "NOT_MAPPED",
  });
  return {
    schemaVersion: 1, kind: "burbot-fundpilot-identity-map",
    metadata: { fundpilotOrigin: app.origin, namespace: "workspace", sourcePortableFile: "burbot-portable.json",
      sourcePortableSha256: sha256(JSON.stringify(batch)), sensitiveAuthIncluded: false },
    policy: { duplicateTolerance: "ALLOW_WHEN_NO_SAFE_MATCH" },
    entities: {
      operators: [row(operator, operatorId)],
      projects: [{ ...row(project, projectId), sourceOperatorKey: operator.key, targetOperatorId: operatorId }],
      recruitments: [{ ...row(round, roundId), sourceOperatorKey: operator.key, targetOperatorId: operatorId,
        sourceProjectKey: project.key, targetProjectId: projectId }],
    },
    childMappings: { physicalFiles: {}, documentRequirements: {}, fundingVariants: {}, geographies: {}, serviceCategories: {} },
    conflicts: [],
    fundpilotSnapshot: {
      institutions: app.state.operators.map(({ id, name }) => ({ id, name })),
      projects: app.state.projects.map(({ id, name, operatorId }) => ({ id, name, institutionId: operatorId })),
      recruitments: app.state.rounds.map(({ id, name, operatorId, values }) => ({
        id, name, institutionId: operatorId, programId: values.programId ?? null,
      })),
    },
  };
}

test("map-file repairs a mapped round and enriches existing records and child rows idempotently", {
  timeout: 150_000,
}, async (t) => {
  const app = await fixture(t);
  const batch = await input();
  const [round, operator, project] = batch.objects;
  const savedOperator = { ...operator.data, id: "8701", email: "old@operator.example", phone: operator.contacts[1].value };
  const savedProject = { id: "8702", name: project.data.name, operatorId: savedOperator.id };
  const savedRound = {
    id: "8703", name: round.data.external_number, operatorId: savedOperator.id, official: round.data.source_number,
    values: { programId: "", aidBasis: "mixed", eligible: "Stare zasady" }, files: [],
    docs: [{ targetId: "8804", label: "Karta usługi", mode: "without_operator_template", purpose: "Zgłoszenie",
      requirement: "conditional", condition: "Poprzedni warunek", description: "Dodatkowe dane" }],
    variants: [{ service: "training", applicant: "enterprise", companySize: "mikro", rate: "63",
      contribution: "monetary", companyCap: "14000", personCap: "2000", notes: "Limit na osobę." }],
    geo: { OBEJMUJE: [], WYKLUCZA: [{ name: "Podkarpackie", code: "18" }] },
  };
  app.state.operators.push(savedOperator);
  app.state.projects.push(savedProject);
  app.state.rounds.push(savedRound);
  await app.put(batch);
  const mapFile = fixtureIdentityMap(app, batch, savedOperator.id, savedProject.id, savedRound.id);
  mapFile.fundpilotSnapshot.recruitments[0].programId = null;
  const options = { mapFile, mapOutput: "learned-map.json" };

  const plan = await app.run("plan", 0, true, undefined, options);
  assert.equal(app.state.writes.length, 0);
  assert.equal(plan.updatedMap.entities.recruitments[0].verification, "SNAPSHOT_ONLY");
  assert.equal(roundRow(plan.reconciliation).status, "UPDATE_AVAILABLE");
  const readOnly = await app.run("reconcile", 0, true, undefined, options);
  assert.ok(roundRow(readOnly.reconciliation).fieldDifferences.includes("projectId"));
  assert.equal(app.state.writes.length, 0);

  const applied = await app.run("apply", 0, true, undefined, options);
  assert.equal(savedOperator.email, operator.contacts[0].value);
  assert.equal(roundRow(applied.execution).status, "UPDATED");
  assert.equal(savedRound.values.programId, savedProject.id);
  assert.equal(savedRound.values.eligible, round.data.eligible_entities);
  assert.equal(savedRound.values.aidBasis, "mixed");
  assert.deepEqual(savedRound.variants.map(({ rate }) => rate).sort(), ["60", "75"]);
  assert.equal(savedRound.geo.OBEJMUJE[0].code, "0225");
  assert.deepEqual(savedRound.geo.WYKLUCZA.map(({ code }) => code).sort(), ["08", "18"]);
  assert.equal(savedRound.files.length, 1);
  assert.equal(savedRound.docs.length, 2);
  const document = savedRound.docs.find(({ label }) => label === "Karta usługi");
  assert.equal(document.condition, "Gdy wybór nastąpił w BUR.");
  assert.equal(document.stage, "ZGLOSZENIE");
  assert.equal(document.responsibility, "client");
  assert.equal(document.originalFile, "");
  assert.equal(document.sourceFile, savedRound.files[0].id);
  assert.equal(applied.updatedMap.entities.recruitments[0].targetId, savedRound.id);
  assert.equal(applied.updatedMap.entities.recruitments[0].verification, "VERIFIED");
  assert.equal(Object.values(applied.updatedMap.childMappings.physicalFiles)[0].targetId, savedRound.files[0].id);
  assert.ok(Object.values(applied.updatedMap.childMappings.documentRequirements).some((row) =>
    row.targetId === "8804" && row.verification === "VERIFIED"));
  assert.ok(Object.values(applied.updatedMap.childMappings.fundingVariants).every((row) =>
    row.targetId === null && row.verification === "LOGICAL_ONLY"));
  assert.equal(projectWrites(app), 0);
  assert.equal(roundWrites(app), 0);

  const writes = app.state.writes.length;
  const updated = { mapFile: applied.updatedMap };
  const repeated = await app.run("resume", 0, true, undefined, updated);
  assert.equal(repeated.summary.counts.CREATED, 0);
  assert.equal(repeated.summary.counts.UPDATED, 0);
  assert.equal(app.state.writes.length, writes);
  assert.equal((await app.run("verify", 0, true, undefined, updated)).summary.mapFile.pendingWrites, 0);

  // Updating a new source revision keeps the existing row's identity when
  // the target editor changes its positional IDs and a save is interrupted.
  savedRound.docs.reverse();
  round.files[1].metadata.condition = "Nowszy warunek po ponownym eksporcie";
  await app.put(batch);
  await app.run("resume", 0, true, undefined, { ...updated, interruptDocuments: true });
  assert.equal(savedRound.docs.find(({ targetId }) => targetId === "8804")?.condition, round.files[1].metadata.condition);
  const recovered = await app.run("reconcile", 0, true, undefined, updated);
  assert.equal(recovered.summary.mapFile.pendingWrites, 0);
  assert.equal(recovered.summary.mapFile.sourceChanged, true);
  await app.run("resume", 0, true, undefined, updated);
  assert.equal(savedRound.docs.length, 2);
  assert.equal(savedRound.files.length, 1);
  assert.equal(app.state.writes.length, writes + 1);
});

test("map-file replaces a stale wrong-owner hint and recovers a committed create after interruption", {
  timeout: 120_000,
}, async (t) => {
  const { app, batch, round, project, targetOperator } = await recoveryFixture(t);
  const other = { id: "8790", name: "Other FundPilot operator" };
  const unrelated = { id: "8791", operatorId: other.id, name: project.data.name };
  app.state.operators.push(other);
  app.state.projects.push(unrelated);
  app.state.rounds.push({ id: "8792", name: round.data.external_number, operatorId: other.id,
    official: round.data.source_number, values: { programId: unrelated.id }, geo: { OBEJMUJE: [], WYKLUCZA: [] },
    files: [], docs: [], variants: [] });
  const mapFile = fixtureIdentityMap(app, batch, targetOperator.id, unrelated.id, "8792");
  const options = { mapFile };
  await app.run("apply", 0, true, undefined, { ...options, interruptProject: true });
  assert.equal(app.state.projects.length, 2);
  const created = app.state.projects.find((item) => item.operatorId === targetOperator.id);

  const recon = await app.run("reconcile", 0, true, undefined, options);
  assert.equal(projectRow(recon.reconciliation).target.id, created.id);
  assert.ok(roundRow(recon.reconciliation).warnings.some(({ code }) => code === "STALE_MAP_TARGET"));
  assert.equal(roundWrites(app), 0);
  const resumed = await app.run("resume", 0, true, undefined, { mapFile: recon.updatedMap });
  assert.equal(app.state.projects.length, 2);
  assert.equal(app.state.rounds.length, 2);
  assert.equal(app.state.rounds[0].operatorId, other.id);
  assert.equal(app.state.rounds[0].values.programId, unrelated.id);
  assert.equal(app.state.rounds[1].values.programId, created.id);
  assert.equal(resumed.updatedMap.entities.projects[0].targetId, created.id);
  assert.equal(resumed.summary.mapFile.ambiguousButCreated >= 1, true);
  await app.run("apply", 0, true, undefined, options);
  assert.equal(projectWrites(app), 1);
  assert.equal(roundWrites(app), 1);
});

test("map-file retains the mapped unlinked round when its draft editor cannot save", { timeout: 75_000 }, async (t) => {
  const { app, batch, round, project, targetOperator } = await recoveryFixture(t);
  const targetProject = { id: "8811", name: project.data.name, operatorId: targetOperator.id };
  const targetRound = { id: "8812", name: round.data.external_number, operatorId: targetOperator.id,
    official: round.data.source_number, values: {}, locked: true, files: [], docs: [], variants: [],
    geo: { OBEJMUJE: [], WYKLUCZA: [] } };
  app.state.projects.push(targetProject);
  app.state.rounds.push(targetRound);
  const mapFile = fixtureIdentityMap(app, batch, targetOperator.id, targetProject.id, targetRound.id);
  const applied = await app.run("apply", 0, true, undefined, { mapFile });
  const existing = roundRow(applied.execution);
  assert.equal(existing.target.id, targetRound.id);
  assert.ok(existing.unsupported.some(({ code, fields }) =>
    code === "UNSUPPORTED_EXISTING_UPDATE" && fields.includes("projectId")));
  assert.equal(applied.updatedMap.entities.recruitments[0].verification, "SNAPSHOT_ONLY");
  assert.deepEqual(app.state.writes, []);
});

async function recoveryFixture(t) {
  const app = await fixture(t);
  const batch = await input();
  const [round, operator, project] = batch.objects;
  delete round.financing;
  delete round.geography;
  delete round.files;
  const targetOperator = { id: "8101", name: operator.data.name, website: operator.data.website,
    email: operator.contacts[0].value, phone: operator.contacts[1].value };
  app.state.operators.push(targetOperator);
  await app.put(batch);
  return { app, batch, round, operator, project, targetOperator };
}

test("the focused inspector reads one project's actual network data without loading an export", { timeout: 45_000 }, async (t) => {
  const app = await fixture(t);
  const project = { id: "8401", name: "Network-backed project", operatorId: "8501" };
  app.state.projects.push(project);
  app.state.hideProjectOwner = true;
  app.state.projectOwnerSurface = "json";
  app.state.tryProjectWriteDuringRead = true;

  const { report, stdout } = await app.inspect(project.id, 0);
  assert.equal(report.result, "PROJECT_OWNER_CONFIRMED");
  assert.deepEqual(report.operatorIds, [project.operatorId]);
  assert.deepEqual(report.evidence, [{
    projectId: project.id, operatorId: project.operatorId, kind: "SERVER_PROJECT_JSON",
    endpointPath: "/api/funding/programs/" + project.id,
    projectFieldPath: "$.data.id", operatorFieldPath: "$.data.operatorId", authoritative: true,
  }]);
  assert.match(stdout, /PROJECT_OWNER_CONFIRMED/u);
  const serialized = JSON.stringify(report);
  for (const secret of ["unrelated-response-cookie", "unrelated-query-token", "private unrelated response text", "fixture_only"]) {
    assert.ok(!serialized.includes(secret));
  }
  assert.deepEqual(app.state.requests, [
    ["GET", "/dashboard/funding/library"],
    ["GET", "/api/funding/programs/" + project.id],
  ]);
  assert.deepEqual(app.state.writes, []);
});

test("a pending project gets an unsigned review row and can recover from a saved server-rendered owner", {
  timeout: 120_000,
}, async (t) => {
  const { app, project, operator, targetOperator } = await recoveryFixture(t);
  app.state.projectResponse = "location";
  app.state.hideProjectOwner = true;
  app.state.projectOwnerSurface = "flight";
  app.state.inspectFormDefaults = true;
  const attempted = await app.run("apply", 2);
  const [persisted] = app.state.projects;
  assert.equal(projectRow(attempted.execution).problems[0].code, "PROJECT_OWNER_UNCONFIRMED");

  const { report } = await app.inspect(persisted.id, 2);
  assert.equal(report.result, "PROJECT_OWNER_UNCONFIRMED");
  assert.deepEqual(report.evidence, []);
  assert.equal(report.observations[0].authoritative, false);
  assert.equal(report.observations[0].operatorId, targetOperator.id);

  const pending = await app.run("reconcile", 2);
  assert.deepEqual(pending.projectMapReview.map(({ candidates, ...row }) => row), [{
    sourceProjectKey: project.key, sourceOperatorKey: operator.key, targetProjectId: persisted.id,
    targetOperatorId: targetOperator.id, confirmed: false, reason: "PROJECT_OWNER_UNCONFIRMED",
  }]);
  assert.equal(pending.summary.projectReconciliation.pendingWrites.length, 1);
  assert.equal(roundWrites(app), 0);

  app.state.inspectFormDefaults = false;
  const recovered = await app.run("reconcile");
  const resolved = projectRow(recovered.reconciliation);
  assert.equal(resolved.target.id, persisted.id);
  assert.equal(resolved.target.operatorId, targetOperator.id);
  assert.equal(resolved.projectVerification.recovered, true);
  assert.ok(resolved.lookup.candidates[0].evidence.some(({ kind, operatorFieldPath }) =>
    kind === "SERVER_RENDERED_PROJECT" && operatorFieldPath === "$.rows[a][3].program.operatorId"));
  assert.deepEqual(recovered.projectMapReview, []);
  assert.equal(projectWrites(app), 1);
  assert.equal(roundWrites(app), 0);
  await app.run("resume");
  assert.equal(projectWrites(app), 1);
  assert.equal(app.state.rounds[0].values.programId, persisted.id);
});

test("conflicting saved server owners remain unresolved even with a proposed manual mapping", {
  timeout: 70_000,
}, async (t) => {
  const { app, project, operator, targetOperator } = await recoveryFixture(t);
  const target = { id: "8601", name: project.data.name, operatorId: targetOperator.id };
  app.state.projects.push(target);
  app.state.hideProjectOwner = true;
  app.state.projectOwnerSurface = "json flight";
  app.state.projectReadDelay = 400;
  app.state.jsonProjectOwner = "8602";
  const { report } = await app.inspect(target.id, 2);
  assert.equal(report.result, "PROJECT_OWNER_CONFLICT");
  assert.deepEqual(report.operatorIds.slice().sort(), [targetOperator.id, app.state.jsonProjectOwner].sort());
  const reviewed = await app.run("reconcile", 2, true, undefined, { projectMap: [{
    sourceProjectKey: project.key, sourceOperatorKey: operator.key, targetProjectId: target.id,
    targetOperatorId: targetOperator.id, confirmed: true,
  }] });
  assert.equal(projectRow(reviewed.reconciliation).problems[0].code, "PROJECT_OWNER_MISMATCH");
  assert.equal(roundRow(reviewed.reconciliation).recruitmentReadiness, "BLOCKED_OWNERSHIP_MISMATCH");
  assert.deepEqual(app.state.writes, []);
});

test("verifies the project from an authoritative creation response when the catalogue exposes no owner", {
  timeout: 100_000,
}, async (t) => {
  const { app, targetOperator } = await recoveryFixture(t);
  app.state.hideProjectOwner = true;
  const applied = await app.run("apply");
  const created = projectRow(applied.execution);
  const [project] = app.state.projects;
  assert.equal(created.status, "CREATED");
  assert.deepEqual([created.target.id, created.target.operatorId], [project.id, targetOperator.id]);
  assert.equal(created.projectVerification.state, "CREATED_VERIFIED");
  const saved = await app.checkpoint(created.id);
  assert.equal(saved.pending, null);
  assert.ok(saved.projectWrite.evidence.some(({ kind, projectId, operatorId }) =>
    kind === "CREATE_RESPONSE" && projectId === project.id && operatorId === targetOperator.id));
  assert.equal(app.state.rounds[0].values.programId, project.id);
  assert.equal((await app.run("reconcile")).summary.projectReconciliation.projects.EXISTING_VERIFIED, 1);
  assert.equal(projectWrites(app), 1);
  assert.equal(roundWrites(app), 1);
});

test("a successful ID-only response stays pending until a reviewed mapping and resumes an existing draft", {
  timeout: 120_000,
}, async (t) => {
  const { app, batch, round, operator, project, targetOperator } = await recoveryFixture(t);
  app.state.projectResponse = "location";
  app.state.hideProjectOwner = true;
  const applied = await app.run("apply", 2);
  const unconfirmed = projectRow(applied.execution);
  const [persisted] = app.state.projects;
  const initialCheckpoint = await app.checkpoint(unconfirmed.id);
  assert.equal(unconfirmed.problems[0].code, "PROJECT_OWNER_UNCONFIRMED");
  assert.equal(unconfirmed.projectVerification.projectExists, true);
  assert.equal(unconfirmed.projectVerification.ownershipConfirmed, false);
  assert.equal(unconfirmed.target, undefined);
  assert.equal(initialCheckpoint.status, "PENDING_VERIFICATION");
  assert.equal(initialCheckpoint.target.id, persisted.id);
  assert.equal(initialCheckpoint.projectWrite.targetOperatorId, targetOperator.id);
  assert.equal(roundRow(applied.execution).recruitmentReadiness, "WAITING_FOR_PROJECT_VERIFICATION");
  assert.equal(roundWrites(app), 0);

  const writeCount = app.state.writes.length;
  const readFrom = app.state.requests.length;
  const pending = await app.run("reconcile", 2);
  assert.match(pending.stdout, /Project exists  YES \| Ownership confirmed  NO/u);
  assert.match(pending.stdout, new RegExp("programId=" + persisted.id, "u"));
  assert.equal(pending.summary.projectReconciliation.pendingWrites.length, 1);
  assert.deepEqual((await app.checkpoint(unconfirmed.id)).pending, initialCheckpoint.pending);
  assert.ok(app.state.requests.slice(readFrom).every(([method]) => method === "GET"));
  app.state.projectFailure = true;
  const unavailable = projectRow((await app.run("reconcile", 2)).reconciliation);
  assert.equal(unavailable.problems[0].code, "PROJECT_IDENTITY_UNCONFIRMED");
  assert.equal(unavailable.projectVerification.targetProjectId, persisted.id);
  assert.equal(unavailable.projectVerification.previousCandidates[0].id, persisted.id);
  assert.deepEqual((await app.checkpoint(unconfirmed.id)).pending, initialCheckpoint.pending);
  app.state.projectFailure = false;
  const blocked = await app.run("resume", 2);
  assert.equal(blocked.summary.writeBlocker.code, "PROJECT_RECONCILIATION_REQUIRED");
  assert.equal(app.state.writes.length, writeCount);

  // The pending project must still block writes when a later export omits it.
  await app.put({ ...batch, objects: [operator] });
  assert.equal((await app.run("resume", 2)).summary.writeBlocker.code, "PROJECT_RECONCILIATION_REQUIRED");
  await app.put(batch);
  const draft = { id: "8201", operatorId: targetOperator.id, name: round.data.external_number,
    official: round.data.source_number, values: {}, files: [], docs: [], variants: [], geo: { OBEJMUJE: [], WYKLUCZA: [] } };
  app.state.rounds.push(draft);
  await app.checkpoint(roundRow(applied.execution).id, (entry) => ({ ...entry,
    pending: { fingerprint: entry.latestFingerprint, startedAt: "2026-01-01T00:00:00.000Z" },
  }));
  const mapping = { sourceProjectKey: project.key, sourceOperatorKey: operator.key,
    targetProjectId: persisted.id, targetOperatorId: targetOperator.id, confirmed: true };
  const withMap = (row, exit) => app.run("reconcile", exit, true, undefined, { projectMap: [row] });
  const namesake = { ...persisted, id: "8202" };
  app.state.projects.push(namesake);
  const conflict = await withMap({ ...mapping, targetProjectId: namesake.id }, 2);
  assert.equal(projectRow(conflict.reconciliation).problems[0].code, "PROJECT_MAP_CONFLICT");
  assert.equal((await app.checkpoint(unconfirmed.id)).target.id, persisted.id);
  const confirmed = await withMap(mapping, 0);
  assert.equal(projectRow(confirmed.reconciliation).target.id, persisted.id);
  assert.equal(confirmed.summary.projectReconciliation.pendingWrites.length, 0);
  assert.equal(roundRow(confirmed.reconciliation).recruitmentReadiness, "READY_AFTER_PARENT_RECOVERY");
  assert.equal(app.state.writes.length, writeCount);
  const resumed = await app.run("resume");
  assert.equal(roundRow(resumed.execution).target.id, draft.id);
  assert.equal(draft.values.programId, persisted.id);
  assert.equal(app.state.rounds.length, 1);
  assert.equal(projectWrites(app), 1);
  assert.equal(roundWrites(app), 0);
  assert.equal((await app.checkpoint(unconfirmed.id)).projectConfirmation.targetProjectId, persisted.id);
});

test("recovers a catalogue-only project without counting an opaque response as creation proof", {
  timeout: 100_000,
}, async (t) => {
  const { app } = await recoveryFixture(t);
  app.state.projectResponse = "opaque";
  const applied = await app.run("apply");
  const saved = projectRow(applied.execution);
  assert.equal(saved.status, "EXISTS");
  assert.equal(saved.projectVerification.state, "EXISTING_VERIFIED");
  assert.equal(saved.target.id, app.state.projects[0].id);
  assert.equal(app.state.rounds[0].values.programId, saved.target.id);
  assert.equal(projectWrites(app), 1);
  await app.run("resume");
  assert.equal(projectWrites(app), 1);
  assert.equal(roundWrites(app), 1);
});

test("recovers a committed project after the mapper is killed before receiving the response", {
  timeout: 100_000,
}, async (t) => {
  const { app } = await recoveryFixture(t);
  const planned = await app.run("plan");
  const { id } = projectRow(planned.reconciliation);
  await app.run("apply", 0, true, undefined, { interruptProject: true });
  const interrupted = await app.checkpoint(id);
  assert.equal(interrupted.status, "CREATE_ATTEMPTED");
  assert.ok(interrupted.pending);
  assert.equal(interrupted.target, undefined);
  assert.equal(app.state.projects.length, 1);
  assert.equal(roundWrites(app), 0);

  // Keep the checkpoint in the old runner's on-disk shape for this restart.
  await app.checkpoint(id, ({ projectWrite, projectVerification, ...entry }) => ({ ...entry,
    status: "FAILED", error: { code: "WRITE_UNCONFIRMED", message: "Prior write could not be verified." },
  }));
  const recovered = await app.run("reconcile");
  const record = projectRow(recovered.reconciliation);
  assert.equal(record.status, "EXISTS");
  assert.equal(record.target.id, app.state.projects[0].id);
  assert.equal(record.projectVerification.recovered, true);
  assert.equal(recovered.summary.projectReconciliation.pendingWrites.length, 0);
  assert.equal(roundRow(recovered.reconciliation).recruitmentReadiness, "READY_AFTER_PARENT_RECOVERY");
  assert.equal(projectWrites(app), 1);
  assert.equal(roundWrites(app), 0);
  await app.run("resume");
  assert.equal(app.state.rounds[0].values.programId, record.target.id);
  assert.equal(projectWrites(app), 1);
  assert.equal(roundWrites(app), 1);
});

test("rejects foreign ownership, selects only the matching namesake and preserves the source scope block", {
  timeout: 110_000,
}, async (t) => {
  const { app, batch, round, operator, project, targetOperator } = await recoveryFixture(t);
  const otherOperator = { key: "another-fixture-operator", type: "operator",
    data: { name: "Other owner", website: "https://other.example" } };
  batch.objects.push(otherOperator);
  const foreignId = "8301";
  app.state.operators.push({ ...otherOperator.data, id: foreignId });
  const wrong = { id: "8302", name: project.data.name, operatorId: foreignId };
  app.state.projects.push(wrong);
  await app.put(batch);
  const mismatch = await app.run("resume");
  assert.equal(projectRow(mismatch.execution).problems[0].code, "PROJECT_OWNER_MISMATCH");
  assert.equal(roundRow(mismatch.execution).recruitmentReadiness, "BLOCKED_OWNERSHIP_MISMATCH");
  assert.deepEqual(app.state.writes, []);
  const rejected = await app.run("reconcile", 2, true, undefined, { projectMap: [{
    sourceProjectKey: project.key, sourceOperatorKey: operator.key, targetProjectId: wrong.id,
    targetOperatorId: targetOperator.id, confirmed: true,
  }] });
  assert.equal(projectRow(rejected.reconciliation).problems[0].code, "PROJECT_OWNER_MISMATCH");

  const matching = { ...wrong, id: "8303", operatorId: targetOperator.id };
  app.state.projects.push(matching);
  const reconciled = await app.run("reconcile");
  assert.equal(projectRow(reconciled.reconciliation).target.id, matching.id);
  round.operators[0].operator.$ref = otherOperator.key;
  await app.put(batch);
  const blocked = await app.run("resume");
  assert.equal(roundRow(blocked.execution).problems[0].code, "RECRUITMENT_PROJECT_SCOPE_MISMATCH");
  assert.equal(roundRow(blocked.execution).recruitmentReadiness, "BLOCKED_OWNERSHIP_MISMATCH");
  assert.deepEqual(app.state.writes, []);
});

test("reports a rejected project write separately from a lost outcome", { timeout: 100_000 }, async (t) => {
  for (const [response, code] of [["rejected", "WRITE_REJECTED"], ["unknown", "WRITE_OUTCOME_UNKNOWN"]]) {
    const { app } = await recoveryFixture(t);
    app.state.projectResponse = response;
    const failed = await app.run("apply", 2);
    const row = projectRow(failed.execution);
    assert.equal(row.problems[0].code, code);
    assert.equal(row.projectVerification.projectExists, null);
    assert.equal((await app.checkpoint(row.id)).status, "PENDING_VERIFICATION");
    assert.equal(roundWrites(app), 0);
  }
});

test("a missing required template blocks only its upload and template document", { timeout: 100_000 }, async (t) => {
  const app = await fixture(t);
  const batch = await input();
  await app.put(batch);
  app.burbot.remove();
  const result = await app.run("apply");
  const [round] = app.state.rounds;
  assert.equal(round.values.eligible, "Mikroprzedsiębiorstwa");
  assert.equal(round.variants.length, 2);
  assert.equal(round.files.length, 0);
  assert.deepEqual(round.docs.map(({ label, sourceFile }) => [label, sourceFile]), [["Karta usługi", ""]]);
  const documents = result.execution.filter(({ entityType }) => entityType === "DOCUMENT_REQUIREMENT");
  assert.deepEqual(documents.map(({ status, mappingCompleteness }) => [status, mappingCompleteness]).sort(),
    [["BLOCKED", "BLOCKED"], ["CREATED", "PARTIAL"]]);
  assert.equal(result.issues.unavailableFiles.length, 1);
  assert.equal(result.issues.unavailableFiles[0].file.originalUrl, batch.sources[1].url);
  assert.match(result.stdout, /BURBOT_FILE_NOT_FOUND/u);
  assert.ok(result.stdout.includes(batch.sources[1].url));
});

test("a requirement without a template or file references creates only a logical document", { timeout: 100_000 }, async (t) => {
  const app = await fixture(t);
  const batch = await input();
  const [round] = batch.objects;
  delete round.financing;
  delete round.geography;
  const [requirement] = round.files.filter(({ without_template }) => without_template);
  delete requirement.source_files;
  round.files = [requirement];
  await app.put(batch);
  await app.run("apply");
  assert.equal(app.burbot.downloads(), 0);
  assert.equal(app.state.rounds[0].files.length, 0);
  assert.equal(app.state.rounds[0].docs.length, 1);
  assert.equal(app.state.rounds[0].docs[0].condition, "Gdy wybór nastąpił w BUR.");
  assert.equal(app.state.rounds[0].docs[0].description, "Regulamin naboru");
});

test("persists an explicit operator mapping using a confirmed matching-name candidate", { timeout: 100_000 }, async (t) => {
  const app = await fixture(t);
  const batch = await input();
  const [, operator] = batch.objects;
  batch.objects = [operator];
  delete operator.data.nip;
  const target = { name: operator.data.name, website: operator.data.website, email: operator.contacts[0].value,
    phone: operator.contacts[1].value };
  app.state.operators.push({ ...target, id: "140" }, { ...target, id: "141" });
  await app.put(batch);
  const initial = await app.run("plan");
  assert.equal(initial.reconciliation[0].status, "AMBIGUOUS");
  assert.deepEqual(initial.losses.operations[0].targetLinks, [140, 141].map((id) =>
    app.origin + "/dashboard/admin/funding/operators/" + id + "/edit"));
  const chosen = await app.run("plan", 0, true, { [operator.key]: "141" });
  assert.equal(chosen.reconciliation[0].status, "EXISTS");
  assert.equal(chosen.reconciliation[0].target.id, "141");
  const conflict = await app.run("plan", 0, true, { [operator.key]: "140" });
  assert.equal(conflict.reconciliation[0].problems[0].code, "OPERATOR_OVERRIDE_CONFLICT");
  const resumed = await app.run("verify");
  assert.equal(resumed.verification[0].target.id, "141");
  assert.equal(resumed.verification[0].status, "VERIFIED");
  assert.deepEqual(app.state.writes, []);
});

test("inherits documents into two rounds with one verified upload and keeps their dates and conditions separate", {
  timeout: 150_000,
}, async (t) => {
  const app = await fixture(t);
  app.state.shareProjectFiles = true;
  const batch = await input();
  const [first, , project] = batch.objects;
  const second = structuredClone(first);
  second.key = "inheritance-second-round";
  second.data.external_number = "Nabór z warunkami projektu";
  second.data.source_number = "R17/2026";
  project.files = structuredClone(first.files);
  project.data.eligible_entities = "Domyślna grupa projektu";
  project.data.application_instructions = "Wyślij przez system projektu.";
  project.financing = [first.financing[0],
    { key: "project-max-rate", company_size: "LARGE", data: { refund_percent_max: 85 } }];
  project.geography = [{ key: "region", name: "podkarpackie", role: "OBEJMUJE", nutsCode: "PL82",
    operator: { $ref: "arleg-fixture" } }];
  first.financing = [];
  delete first.data.application_instructions;
  first.data.godzinaRozpoczecia = "09:15:00";
  first.data.planned_end_ceil_date = "2030-07-01";
  second.geography = [];
  second.financing = [];
  second.files = [];
  delete second.data.eligible_entities;
  delete second.data.application_instructions;
  delete second.data.dataZakonczeniaDo;
  second.data.planned_end_ceil_date = "2030-07-01";
  batch.objects.push(second);
  await app.put(batch);

  const plan = await app.run("plan");
  assert.deepEqual(app.state.writes, []);
  assert.equal(plan.effective.recruitments[0].documentRequirements.length, 2);
  assert.equal(plan.effective.recruitments[1].documentRequirements.length, 2);
  const applied = await app.run("apply");
  const a = app.state.rounds.find(({ official }) => official === "R16/2026");
  const b = app.state.rounds.find(({ official }) => official === "R17/2026");
  assert.ok(a && b);
  assert.equal(a.values.eligible, "Mikroprzedsiębiorstwa");
  assert.equal(b.values.eligible, "Domyślna grupa projektu");
  assert.equal(b.values.application, project.data.application_instructions);
  assert.equal(a.values.startAt, "2026-12-01T09:15");
  assert.equal(a.values.endAt, "");
  assert.equal(b.values.endDate, "");
  assert.equal(b.values.endAt, "");
  assert.ok(a.geo.OBEJMUJE.some(({ code, name }) => code === "18" && name === "Podkarpackie"));
  assert.deepEqual(a.variants.map(({ rate }) => rate), ["75"]);
  assert.deepEqual(b.variants.map(({ rate }) => rate), ["75"]);
  const proposals = applied.losses.operations.filter(({ conversion }) => conversion.rule === "REPRESENTATIVE_RATE_PROPOSAL");
  assert.equal(proposals.length, 2);
  assert.ok(proposals.every(({ mappingCompleteness, status }) => mappingCompleteness === "PARTIAL" && status === "BLOCKED"));
  const attachment = app.state.rounds.flatMap(({ files }) => files);
  assert.equal(attachment.length, 1);
  assert.equal(app.burbot.downloads(), 1);
  for (const round of [a, b]) {
    assert.equal(round.docs.length, 2);
    assert.equal(round.docs.find(({ mode }) => mode === "operator_template").originalFile, attachment[0].id);
    assert.equal(round.docs.find(({ mode }) => mode === "without_operator_template").sourceFile, attachment[0].id);
  }
  const writes = app.state.writes.length;
  await app.run("resume");
  assert.equal(app.state.writes.length, writes);
  assert.equal(app.burbot.downloads(), 1);
});
