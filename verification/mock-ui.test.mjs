import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { serveFundPilot } from "./fundpilot-fixture.mjs";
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

  async function run(mode, expectedExit = 0, explicit = true, operatorMap) {
    let code = 0;
    let stderr;
    let stdout;
    const env = { ...process.env, FUNDPILOT_URL: baseUrl, MAPPER_BUILD_CONTEXT: cwd,
      BURBOT_MAPPER_URL: burbot.origin, BURBOT_MAPPER_TOKEN: token };
    const overridePath = join(directory, "imports/operator-map.json");
    if (operatorMap) await writeFile(overridePath, JSON.stringify(operatorMap));
    try {
      if (compose) {
        ({ stdout } = await exec("docker", ["compose", "--project-directory", directory, "-f", join(cwd, "compose.yaml"),
          "-p", "fundpilot-mapper-ci", "run", "--rm", "mapper",
          "--mode", mode,
          ...(operatorMap ? ["--operator-map", "/input/operator-map.json"] : []),
          ...(explicit ? ["--input", "/input/burbot-portable.json"] : [])],
        { cwd, signal: t.signal, timeout: 85_000, env }));
      } else {
        ({ stdout } = await exec(process.execPath, ["src/mapper.mjs", "--mode", mode,
          "--base-url", baseUrl, "--input-dir", join(directory, "imports"),
          "--data", join(directory, "migration-data"), "--out", join(directory, "migration-output"),
          "--downloads", join(directory, "downloads"), "--auth", join(directory, ".auth/fundpilot.json"),
          ...(operatorMap ? ["--operator-map", overridePath] : []),
          ...(explicit ? ["--input", file] : [])], { cwd, signal: t.signal, timeout: 85_000, env }));
      }
    } catch (error) {
      code = error.code;
      stderr = error.stderr ?? error.message;
      stdout = error.stdout;
    }
    const report = async (name) => {
      const path = join(directory, "migration-output", name + ".json");
      return JSON.parse(await readFile(path, "utf8"));
    };
    if (code !== expectedExit) {
      const details = await report("verification").catch(() => null);
      assert.equal(code, expectedExit, [stderr, JSON.stringify(details)].filter(Boolean).join("\n"));
    }
    return { stdout, summary: await report("summary"), execution: await report("execution"),
      verification: await report("verification"), reconciliation: await report("reconciliation"), issues: await report("issues"),
      losses: await report("mapping-losses"), effective: await report("effective-recruitments") };
  }
  return { ...remote, run, burbot, put: (data) => {
    const attachment = data.sources.find(({ key }) => key === "attachment");
    if (attachment) attachment.url = burbot.origin + "/files/" + fileId + "/application.pdf";
    return writeFile(file, JSON.stringify(data));
  } };
}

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
