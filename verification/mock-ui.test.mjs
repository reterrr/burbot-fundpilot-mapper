import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { serveFundPilot } from "./fundpilot-fixture.mjs";

const exec = promisify(execFile);
const cwd = fileURLToPath(new URL("../", import.meta.url));
const compose = process.env.MAPPER_TEST_COMPOSE === "1";
const input = () => readFile(join(cwd, "test/fixtures/portable-workspace.json"), "utf8").then(JSON.parse);

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "mapper-ui-"));
  const file = join(directory, "imports/burbot-portable.json");
  const remote = await serveFundPilot({ listen: compose ? "0.0.0.0" : "127.0.0.1" });
  t.after(() => remote.close());
  t.after(() => rm(directory, { recursive: true, force: true }));
  await Promise.all([".auth", "imports/files", "downloads", "migration-data", "migration-output"].map(
    (path) => mkdir(join(directory, path), { recursive: true }),
  ));
  const baseUrl = compose ? "http://host.docker.internal:" + remote.port : remote.origin;
  const auth = {
    cookies: [{ name: "fixture_only", value: "test", domain: new URL(baseUrl).hostname, path: "/",
      sameSite: "Lax", secure: false, httpOnly: true, expires: -1 }],
    origins: [],
  };
  await writeFile(join(directory, ".auth/fundpilot.json"), JSON.stringify(auth));
  await writeFile(join(directory, "imports/files/application.pdf"), "%PDF-1.4\n% synthetic template\n%%EOF\n");

  async function run(mode, expectedExit = 0, explicit = true) {
    let code = 0;
    let stderr;
    try {
      if (compose) {
        await exec("docker", ["compose", "--project-directory", directory, "-f", join(cwd, "compose.yaml"),
          "-p", "fundpilot-mapper-ci", "run", "--rm", "mapper",
          "--mode", mode, "--local-files", "/input/files",
          ...(explicit ? ["--input", "/input/burbot-portable.json"] : [])],
        { cwd, signal: t.signal, timeout: 85000, env: { ...process.env, FUNDPILOT_URL: baseUrl, MAPPER_BUILD_CONTEXT: cwd } });
      } else {
        await exec(process.execPath, ["src/mapper.mjs", "--mode", mode,
          "--base-url", baseUrl, "--input-dir", join(directory, "imports"),
          "--data", join(directory, "migration-data"), "--out", join(directory, "migration-output"),
          "--downloads", join(directory, "downloads"), "--auth", join(directory, ".auth/fundpilot.json"),
          "--local-files", join(directory, "imports/files"), ...(explicit ? ["--input", file] : [])], { cwd, signal: t.signal, timeout: 85000 });
      }
    } catch (error) {
      code = error.code;
      stderr = error.stderr ?? error.message;
    }
    const report = async (name) => {
      const path = join(directory, "migration-output", name + ".json");
      return JSON.parse(await readFile(path, "utf8"));
    };
    if (code !== expectedExit) {
      const details = await report("verification").catch(() => null);
      assert.equal(code, expectedExit, [stderr, JSON.stringify(details)].filter(Boolean).join("\n"));
    }
    return { summary: await report("summary"), execution: await report("execution"),
      verification: await report("verification"), reconciliation: await report("reconciliation") };
  }
  return { ...remote, run, put: (data) => writeFile(file, JSON.stringify(data)),
    removeLocalTemplate: () => rm(join(directory, "imports/files/application.pdf")) };
}

test("plan, apply, verify and repeated apply through the recorded form controls", { timeout: 150_000 }, async (t) => {
  const app = await fixture(t);
  const batch = await input();
  await app.put(batch);
  const plan = await app.run("plan", 0, false);
  assert.equal(app.state.writes.length, 0);
  assert.equal(plan.summary.counts.NEW, 1);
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
  // Reuse the verified bytes in the durable cache after the recovery directory is emptied.
  await app.removeLocalTemplate();
  const again = await app.run("apply");
  assert.equal(again.summary.counts.UNCHANGED, 11);
  assert.equal(again.execution.find((item) => item.entityType === "PHYSICAL_FILE").file.cached, true);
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
