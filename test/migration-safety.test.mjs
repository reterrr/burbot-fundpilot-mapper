import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { normalizePortable, resolvePortableDependencies } from "../src/burbot/portable.mjs";
import { buildPlan } from "../src/migration/planner.mjs";
import { loadRegistry } from "../src/migration/registry.mjs";
import { migrate } from "../src/migration/run.mjs";

const exec = promisify(execFile);
const cwd = new URL("..", import.meta.url);

const operator = { key: "OPERATOR", type: "operator", data: { name: "Operator from input" } };
const project = { key: "PROJECT", type: "project", data: { name: "Referenced project", number: "01" },
  operators: [{ key: "MAIN", operator: { $ref: "OPERATOR" }, operator_type: "GLOWNY" }] };
const round = { key: "ROUND", type: "recruitment", data: { external_number: "Selected", project_id: { $ref: "PROJECT" } },
  operators: [{ key: "ROUND-MAIN", operator: { $ref: "OPERATOR" }, operator_type: "GLOWNY" }] };
const workspace = { fingerprint: "a".repeat(64), revision: 15 };
const portable = (objects) => ({ version: 1, offset_unit: "unicode_codepoint", sources: [], workspace, objects });

test("asks only for explicitly absent parents and preserves submitted business values", async () => {
  const submitted = portable([round, operator]);
  const lookups = [];
  const resolved = await resolvePortableDependencies(submitted, {
    async dependencies(receipt, keys) {
      assert.deepEqual(receipt, workspace);
      lookups.push(...keys);
      return { objects: [project, { ...operator, data: { name: "Newer data" } },
        { ...project, key: "UNRELATED" }], problems: [] };
    },
  });
  assert.deepEqual(lookups, [{ owner: "ROUND", key: "PROJECT", type: "project" }]);
  assert.deepEqual(resolved, { recovered: [project], issues: [] });
  const { plan } = buildPlan(normalizePortable(submitted, resolved));
  assert.equal(plan.provenance, submitted);
  assert.equal(plan.operations.find((row) => row.entityType === "OPERATOR").payload.name, operator.data.name);
  assert.equal(plan.operations.find((row) => row.entityType === "RECRUITMENT").payload.projectId, "PROJECT");
  assert.deepEqual(plan.recoveredDependencies, [project]);
  assert.equal(plan.missingReferences.length, 0);
});

test("missing and changed workspace receipts fail without replacing or enumerating records", async () => {
  const f = portable([round]);
  const old = await resolvePortableDependencies({ ...f, workspace: undefined }, {
    dependencies: () => assert.fail("Unverified legacy input was sent to the service"),
  });
  assert.equal(old.recovered.length, 0);
  assert.ok(old.issues.every(({ code }) => code === "BURBOT_WORKSPACE_UNCONFIRMED"));
  const conflict = await resolvePortableDependencies(f, {
    async dependencies() { return { objects: [], problems: [
      { owner: "ROUND", key: "PROJECT", type: "project", code: "BURBOT_DEPENDENCY_RELATION_CONFLICT", message: "Parent changed" },
    ] }; },
  });
  assert.equal(conflict.recovered.length, 0);
  const { plan } = buildPlan(normalizePortable(f, conflict));
  assert.ok(plan.blockingIssues.some(({ code }) => code === "BURBOT_DEPENDENCY_RELATION_CONFLICT"));
  assert.ok(plan.missingReferences.length);
});

test("an identity-only recovered parent reuses prior mappings without resetting their full-source baseline", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "mapper-scoped-"));
  const registry = await loadRegistry(directory, "known-target");
  t.after(async () => { registry.close(); await rm(directory, { recursive: true, force: true }); });
  const original = { ...project, data: { ...project.data, notes: "Existing project notes" } };
  const remote = { lookup: async ({ operation, context }) => ({ status: "FOUND_EXACT",
    target: { id: operation.entityType, scope: context.operator?.id ?? "" } }) };
  const run = (document, resolved) => migrate({ plan: buildPlan(normalizePortable(document, resolved)).plan,
    remote, registry, mode: "plan" });
  const first = await run(portable([operator, original, round]));
  const id = first["reconciliation.json"].find(({ entityType }) => entityType === "OPERATOR_PROJECT").id;
  const before = registry.get([id]).baselineFingerprint;
  const selected = await run(portable([operator, round]), { recovered: [project] });
  assert.equal(selected["reconciliation.json"].find((item) => item.id === id).status, "UNCHANGED");
  assert.equal(registry.get([id]).baselineFingerprint, before);
  const changed = await run(portable([operator, { ...original, data: { ...original.data, notes: "Changed" } }, round]));
  assert.equal(changed["reconciliation.json"].find((item) => item.id === id).status, "UPDATE_AVAILABLE");
});

test("rejects unconfirmed production writes and fixtures even when confirmed", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "mapper-production-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "input.json");
  const invoke = (...flags) => exec(process.execPath, ["src/mapper.mjs", "--input", file, "--base-url",
    "https://fundpilot.pl", "--auth", join(directory, "unavailable-auth.json"), "--data", join(directory, "data"),
    "--out", join(directory, "output"), ...flags], { cwd });
  await writeFile(file, JSON.stringify(portable([operator])));
  for (const mode of ["apply", "resume"]) {
    await assert.rejects(invoke("--mode", mode, "--namespace", "smoke-test"), { stderr: /PRODUCTION_WRITE_NOT_CONFIRMED/u });
  }
  await writeFile(file, await readFile(new URL("fixtures/portable-workspace.json", import.meta.url)));
  await assert.rejects(invoke("--mode", "apply", "--confirm-production"), { stderr: /SYNTHETIC_PRODUCTION_INPUT/u });
  await assert.rejects(invoke("--mode", "resume", "--confirm-production"), { stderr: /SYNTHETIC_PRODUCTION_INPUT/u });
  await assert.rejects(invoke(), { stdout: /AUTH_REQUIRED/u });
  const report = JSON.parse(await readFile(join(directory, "output", "summary.json"), "utf8"));
  assert.equal(report.mode, "plan");
});

test("explicit AI and other formats are never interpreted as Portable exports", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "mapper-format-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "input.json");
  for (const [format, code] of [["burbot-ai-import", /AI_IMPORT_REVIEW_REQUIRED/u],
    ["burbot-ai-view", /UNSUPPORTED_INPUT/u]]) {
    await writeFile(file, JSON.stringify({ ...portable([operator]), format }));
    await assert.rejects(exec(process.execPath, ["src/mapper.mjs", "--input", file], { cwd }), { stderr: code });
  }
});
