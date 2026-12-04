import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { findExistingOperatorProject } from "../src/fundpilot/identities.mjs";
import { projectTargetFromUrl } from "../src/fundpilot/page.mjs";
import { readProjectMap } from "../src/migration/project-recovery.mjs";

const origin = "https://fundpilot.example";
const project = { name: "Projekt z testu", code: "TEST.001" };
const candidate = { value: "2101", label: project.name };
const operatorId = "3101";
const otherOperator = "3102";
const lookup = (entries, options) => findExistingOperatorProject(null, project, operatorId, {
  origin, list: async () => entries, read: async ({ id }) =>
    ({ option: entries.find(({ value }) => value === id), evidence: [] }),
  ...options,
});

test("extracts a project pointer from a same-origin library URL with exactly one ID", () => {
  const path = "/dashboard/funding/library?programId=" + candidate.value;
  assert.deepEqual(projectTargetFromUrl(path, origin), { id: candidate.value, url: origin + path });
  assert.equal(projectTargetFromUrl("https://unrelated.example" + path, origin), null);
  assert.equal(projectTargetFromUrl(path + "&programId=2102", origin), null);
  assert.equal(projectTargetFromUrl("/dashboard/funding/other?programId=2101", origin), null);
});

test("distinguishes known catalogue existence from identity and owner confirmation", async () => {
  const unconfirmed = await lookup([candidate], { pending: true });
  assert.equal(unconfirmed.problem.code, "PROJECT_OWNER_UNCONFIRMED");
  assert.deepEqual(unconfirmed.candidates[0], {
    id: candidate.value, url: origin + "/dashboard/funding/library?programId=" + candidate.value,
    name: project.name, exists: true, identityMatches: true, ownership: "UNKNOWN", ownerIds: [],
    reopened: true, evidence: [],
  });
  const mismatch = await lookup([{ ...candidate, operatorId, code: "OTHER" }]);
  assert.equal(mismatch.problem.code, "PROJECT_IDENTITY_UNCONFIRMED");
  assert.equal(mismatch.candidates[0].identityMatches, false);
  assert.equal(mismatch.candidates[0].ownership, "CONFIRMED");
  assert.equal((await lookup([])).status, "NOT_FOUND");
  assert.equal((await lookup([], { pending: true })).problem.code, "WRITE_OUTCOME_UNKNOWN");
  const observed = await lookup([], { pending: true, mapped: { id: candidate.value } });
  assert.equal(observed.problem.code, "PROJECT_IDENTITY_UNCONFIRMED");
  assert.equal(observed.candidates[0].exists, null);
});

test("uses explicit scoped evidence for same-name projects and refuses contradictory ownership", async () => {
  const owned = { ...candidate, operatorId };
  const namesake = { ...candidate, value: "2102", operatorId: otherOperator };
  assert.equal((await lookup([owned, namesake])).target.id, owned.value);
  assert.equal((await lookup([namesake])).problem.code, "PROJECT_OWNER_MISMATCH");
  assert.equal((await lookup([owned, { ...namesake, operatorId: undefined }])).problem.code,
    "PROJECT_IDENTITY_UNCONFIRMED");
  const conflicting = await lookup([{ ...owned, groupOperatorId: otherOperator }]);
  assert.equal(conflicting.problem.code, "PROJECT_OWNER_MISMATCH");
  assert.deepEqual(conflicting.candidates[0].ownerIds, [operatorId, otherOperator]);
});

test("accepts a pinned create receipt and keeps any saved owner conflict visible", async () => {
  const options = { pending: true, mapped: { id: candidate.value },
    writeEvidence: [{ kind: "CREATE_RESPONSE", projectId: candidate.value, operatorId, created: true }] };
  assert.equal((await lookup([candidate], options)).target.operatorId, operatorId);
  assert.equal((await lookup([{ ...candidate, operatorId: otherOperator }], options)).problem.code,
    "PROJECT_OWNER_MISMATCH");
  assert.equal((await lookup([{ ...candidate, label: "Different project" }], options)).problem.code,
    "PROJECT_IDENTITY_UNCONFIRMED");
});

test("manual confirmation requires a corroborated project and cannot override known ownership or another claim", async () => {
  const manual = { targetProjectId: candidate.value, targetOperatorId: operatorId };
  const chosen = await lookup([candidate], { manual });
  assert.equal(chosen.projectConfirmedManually, true);
  assert.equal(chosen.target.id, candidate.value);
  assert.equal((await lookup([candidate], { manual, otherMapped: () => true })).problem.code, "PROJECT_MAP_CONFLICT");
  assert.equal((await lookup([{ ...candidate, operatorId: otherOperator }], { manual })).problem.code,
    "PROJECT_OWNER_MISMATCH");
  assert.equal((await lookup([], { manual })).problem.code, "PROJECT_IDENTITY_UNCONFIRMED");
});

test("parses an explicitly confirmed mapping and rejects duplicate assignments and invalid IDs", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "mapper-project-map-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const file = join(directory, "map.json");
  const row = { sourceProjectKey: "test-project", sourceOperatorKey: "test-operator",
    targetProjectId: candidate.value, targetOperatorId: operatorId, confirmed: true };
  const put = (rows) => writeFile(file, JSON.stringify(rows));
  await put([row]);
  assert.deepEqual((await readProjectMap(file)).get(row.sourceProjectKey), row);
  for (const invalid of [[{ ...row, confirmed: false }], [{ ...row, targetOperatorId: 123 }],
    [row, { ...row, sourceProjectKey: "second-project" }], [row, { ...row, targetProjectId: "2102" }]]) {
    await put(invalid);
    await assert.rejects(readProjectMap(file), { code: "INVALID_PROJECT_MAP" });
  }
});
