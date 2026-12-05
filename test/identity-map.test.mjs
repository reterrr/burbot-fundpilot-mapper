import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { normalizePortable, readPortableInput } from "../src/burbot/portable.mjs";
import { findMappedIdentity } from "../src/fundpilot/map-identities.mjs";
import { readMapFile, validateMapFile } from "../src/migration/identity-map.mjs";
import { operationId, buildPlan } from "../src/migration/planner.mjs";
import { loadRegistry } from "../src/migration/registry.mjs";
import { migrate } from "../src/migration/run.mjs";

const origin = "https://fundpilot.example";
const namespace = "workspace";
const operator = { key: "OP_TEST", type: "operator", data: { name: "Example institution", website: "https://operator.example" } };
const assignment = { key: "main", operator: { $ref: operator.key }, operator_type: "GLOWNY" };
const project = { key: "PR_TEST", type: "project", data: { name: "Szansą na zmianę w pilskim subregionie" }, operators: [assignment] };
const recruitment = { key: "ROUND_TEST", type: "recruitment",
  data: { external_number: "Round title", project_id: { $ref: project.key } }, operators: [assignment] };
const portable = (...objects) => ({ version: 1, offset_unit: "unicode_codepoint", objects, sources: [] });
const planFor = (...objects) => buildPlan(normalizePortable(portable(...objects))).plan;
const plan = planFor(operator, project, recruitment);
const digest = "a".repeat(64);
const map = {
  schemaVersion: 1, kind: "burbot-fundpilot-identity-map",
  metadata: { fundpilotOrigin: origin, namespace, sourcePortableFile: "test.json", sourcePortableSha256: digest },
  policy: { duplicateTolerance: "ALLOW_WHEN_NO_SAFE_MATCH" },
  entities: {
    operators: [{ sourceKey: operator.key, sourceName: operator.data.name, targetId: "128",
      action: "REUSE_AND_ENRICH", verification: "SNAPSHOT_ONLY" }],
    projects: [{ sourceKey: project.key, sourceName: project.data.name, sourceOperatorKey: operator.key,
      targetId: "16", targetOperatorId: "128", targetName: "Szansę na zmianę w pilskim subregionie",
      match: "SAME_OWNER_NAME_VARIANT", action: "REUSE_AND_ENRICH", verification: "SNAPSHOT_ONLY" }],
    recruitments: [{ sourceKey: recruitment.key, sourceName: recruitment.data.external_number, sourceOperatorKey: operator.key,
      sourceProjectKey: project.key, targetId: "304", targetProjectId: "16", targetOperatorId: "128",
      action: "REUSE_AND_ENRICH", verification: "SNAPSHOT_ONLY" }],
  },
  childMappings: { physicalFiles: {}, documentRequirements: {}, fundingVariants: {}, geographies: {}, serviceCategories: {} },
  fundpilotSnapshot: {
    institutions: [{ id: "128", name: operator.data.name }],
    projects: [{ id: "16", institutionId: "128", name: "Szansę na zmianę w pilskim subregionie" }],
    recruitments: [{ id: "304", institutionId: "128", programId: null, name: "Round title" }],
  },
  conflicts: [],
};

test("validates map provenance, positive ID strings and unique scoped source keys", () => {
  const context = { origin, namespace, plan, sourceFingerprint: digest };
  const validated = validateMapFile(map, context);
  assert.equal(validated.sourceChanged, false);
  assert.deepEqual(validated.seed, {
    operators: { mapped: 1, createIfMissing: 0 }, projects: { mapped: 1, createIfMissing: 0 },
    recruitments: { mapped: 1, createIfMissing: 0 },
  });
  assert.equal(validateMapFile(map, { ...context, sourceFingerprint: "b".repeat(64) }).sourceChanged, true);
  for (const edit of [
    (data) => { data.metadata.fundpilotOrigin = "https://another.example"; },
    (data) => { data.metadata.namespace = "wrong"; },
    (data) => { data.metadata.sourcePortableSha256 = "unknown"; },
    (data) => { data.metadata.cookies = []; },
    (data) => { data.entities.projects[0].targetId = 16; },
    (data) => { data.entities.recruitments[0].sourceProjectKey = "WRONG"; },
    (data) => { data.entities.recruitments[0].targetProjectId = "20"; },
    (data) => { data.entities.projects[0].targetOperatorId = "132"; },
    (data) => { data.entities.operators.push(data.entities.operators[0]); },
  ]) {
    const invalid = structuredClone(map);
    edit(invalid);
    assert.throws(() => validateMapFile(invalid, context), { code: "INVALID_MAP_FILE" });
  }
});

test("revalidates project 16 by a close title and explicit owner, then rejects a wrong owner", async () => {
  const hint = map.entities.projects[0];
  const operation = { entityType: "OPERATOR_PROJECT", payload: {} };
  const request = { operation, payload: { name: hint.sourceName }, context: { operator: { id: "128" } }, mapBinding: hint };
  const result = await findMappedIdentity(request, null, {
    origin, read: async ({ id }) => { assert.equal(id, "16"); return { option: { label: hint.targetName },
      evidence: [{ operatorId: "128" }] }; },
    list: () => assert.fail("A directly verified target needs no full catalogue lookup."),
  });
  assert.equal(result.target.id, "16");
  assert.deepEqual(result.differences, ["name"]);
  const wrong = await findMappedIdentity({ ...request, context: { operator: { id: "158" } },
    mapBinding: { ...hint, targetId: "20" } }, null, {
    origin, list: async () => [{ label: hint.sourceName, value: "20", operatorId: "132" }],
    read: async () => ({ option: { label: hint.sourceName }, evidence: [{ operatorId: "132" }] }),
  });
  assert.equal(wrong.status, "NOT_FOUND");
  assert.deepEqual(wrong.warnings.map(({ code }) => code), ["STALE_MAP_TARGET", "POSSIBLE_DUPLICATE"]);
  assert.deepEqual(wrong.existingIds, ["20"]);
});

test("a mapped unlinked round is repaired only with a separately verified owner", async () => {
  const hint = map.entities.recruitments[0];
  const request = { operation: { entityType: "RECRUITMENT", payload: {} },
    payload: { name: hint.sourceName, official: "03/SR/2026" },
    context: { operator: { id: "129" }, project: { id: "17", operatorId: "129" } }, mapBinding: hint };
  const read = async ({ id }) => ({ id, name: hint.sourceName, scope: "129", ownerIds: ["129"], operatorId: "129",
    draft: true, fields: { name: hint.sourceName, official: "03/SR/2026" },
    storedFields: ["programId", "name", "official"], projectId: null });
  const selected = await findMappedIdentity(request, null, { origin, read, list: async () => [] });
  assert.equal(selected.target.id, "304");
  assert.deepEqual(selected.differences, ["projectId"]);
  assert.equal(selected.canContinue, true);
  const other = await findMappedIdentity({ ...request, mapBinding: { ...hint, targetId: "279" } }, null, {
    origin, list: async () => [{ id: "279", name: hint.sourceName, operatorId: "108" }],
    read: async (pointer) => ({ ...await read(pointer), ownerIds: ["108"], projectId: "4" }),
  });
  assert.equal(other.status, "NOT_FOUND");
  assert.ok(other.warnings.some(({ code }) => code === "POSSIBLE_DUPLICATE"));
});

test("a conflicting registry binding quarantines one source without overwriting it or stopping others", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "identity-map-registry-"));
  const registry = await loadRegistry(directory, namespace);
  t.after(async () => { registry.close(); await rm(directory, { recursive: true, force: true }); });
  const other = { key: "OP_SECOND", type: "operator", data: { name: "Second institution" } };
  const testPlan = planFor(operator, other);
  const supplied = structuredClone(map);
  supplied.entities.projects = [];
  supplied.entities.recruitments = [];
  const mapFile = validateMapFile(supplied, { origin, namespace, plan: testPlan });
  const key = operationId("OPERATOR", operator.key);
  registry.save([key], { entityType: "OPERATOR", sourceKey: operator.key,
    target: { id: "130", scope: "", name: operator.data.name } });
  const remote = { lookup: async ({ operation }) => {
    assert.equal(operation.sourceObjectId, other.key);
    return { status: "FOUND_EXACT", target: { id: "201", scope: "", name: other.data.name }, differences: [] };
  } };
  const reports = await migrate({ plan: testPlan, remote, registry, mode: "apply", mapFile });
  const conflict = reports["execution.json"].find(({ sourceObjectId }) => sourceObjectId === operator.key);
  assert.equal(conflict.problems[0].code, "MAP_REGISTRY_CONFLICT");
  assert.equal(registry.get([key]).target.id, "130");
  assert.deepEqual(reports["map-file.updated.json"].entities.operators.map(({ targetId }) => targetId).sort(), ["128", "201"]);
});

const suppliedMap = new URL("../imports/map-file.json", import.meta.url);
const suppliedExport = new URL("../imports/burbot-portable-2026-12-04T16-35-45-142Z-docx-fixed(2).json", import.meta.url);
const suppliedAvailable = await Promise.all([access(suppliedMap), access(suppliedExport)]).then(() => true, () => false);
test("the supplied map covers the 127 source objects and all seven reviewed catalogue cases", {
  skip: suppliedAvailable ? false : "Private import artifacts are not stored in Git.",
}, async () => {
  const input = await readPortableInput(suppliedExport.pathname);
  const { plan } = buildPlan(normalizePortable(input.document, { fingerprint: input.fingerprint }));
  const validated = await readMapFile(suppliedMap, { origin: "https://fundpilot.pl", namespace, plan,
    sourceFingerprint: input.fingerprint });
  assert.equal(validated.sourceChanged, false);
  assert.equal(input.document.objects.length, 127);
  assert.deepEqual(validated.seed, {
    operators: { mapped: 39, createIfMissing: 0 }, projects: { mapped: 42, createIfMissing: 1 },
    recruitments: { mapped: 5, createIfMissing: 40 },
  });
  const { entities, fundpilotSnapshot, conflicts } = JSON.parse(await readFile(suppliedMap, "utf8"));
  assert.deepEqual(entities.recruitments.flatMap(({ targetId }) => targetId ?? []).sort(), ["287", "290", "301", "303", "304"]);
  assert.equal(fundpilotSnapshot.recruitments.find(({ id }) => id === "304").programId, null);
  assert.equal(fundpilotSnapshot.recruitments.find(({ id }) => id === "279").institutionId, "108");
  assert.equal(entities.projects.find(({ sourceKey }) => sourceKey === "PR_WM_004").targetOperatorId, "158");
  assert.equal(entities.projects.find(({ targetId }) => targetId === "16").match, "SAME_OWNER_NAME_VARIANT");
  assert.equal(conflicts.length, 7);
});
