import assert from "node:assert/strict";
import { test } from "node:test";
import { flightDocuments, projectAssociations } from "../src/fundpilot/project-owner-data.mjs";
import { projectMapReview } from "../src/migration/project-recovery.mjs";

const projectId = "4101";
const operatorId = "4201";
const saved = { id: projectId, operator_id: operatorId };
const context = { projectId, url: new URL("https://fundpilot.example/dashboard/funding/library?programId=" + projectId),
  kind: "SERVER_RENDERED_PROJECT" };

test("saved program records carry the owning operator and its exact field paths", () => {
  const [authority] = projectAssociations({ props: { programs: [saved] } }, context);
  assert.deepEqual(authority, {
    projectId, operatorId, kind: context.kind, endpointPath: "/dashboard/funding/library",
    projectFieldPath: "$.props.programs[0].id", operatorFieldPath: "$.props.programs[0].operator_id", authoritative: true,
  });
  assert.deepEqual(projectAssociations({ project: { ...saved, id: "4102" } }, context), []);
  assert.deepEqual(projectAssociations({ project: { id: projectId }, operator: { id: operatorId } }, context), []);
});

test("FundPilot saved programs[].institutionId confirms the operator that owns a project", () => {
  const snapshot = {
    programs: [
      { id: "33", institutionId: 900, name: "Other project" },
      { id: projectId, institutionId: Number(operatorId), name: "Expected project" },
    ],
    allRoundOptions: [{ programId: projectId, institutionId: 999 }],
  };
  const observations = projectAssociations(snapshot, {
    ...context,
    url: new URL("https://fundpilot.example/api/admin/funding/library"),
    kind: "SERVER_PROJECT_JSON",
  });
  assert.deepEqual(observations, [
    {
      projectId, operatorId, kind: "SERVER_PROJECT_JSON", endpointPath: "/api/admin/funding/library",
      projectFieldPath: "$.programs[1].id",
      operatorFieldPath: "$.programs[1].institutionId",
      authoritative: true,
    },
    {
      projectId, operatorId: "999", kind: "SERVER_PROJECT_JSON", endpointPath: "/api/admin/funding/library",
      projectFieldPath: "$.allRoundOptions[0].programId",
      operatorFieldPath: "$.allRoundOptions[0].institutionId",
      authoritative: false,
    },
  ].reverse());
});

test("institutionId does not confirm ownership outside saved program records", () => {
  const sample = { programId: projectId, institutionId: operatorId };
  const results = projectAssociations({ allRoundOptions: [sample], createForm: { program: sample } }, context);
  assert.equal(results.length, 2);
  assert.ok(results.every((r) => !r.authoritative));
});

test("form values and references in other records are observations only", () => {
  for (const payload of [
    { createForm: { program: saved } },
    { round: { programId: projectId, operatorId } },
    { project: { ...saved, programId: "4102" } },
    { program: { ...saved, type: "recruitment" } },
  ]) {
    const observations = projectAssociations(payload, context);
    assert.equal(observations.length, 1);
    assert.equal(observations[0].authoritative, false);
  }
});

test("sanitizes endpoint segments and paths and discards sensitive subtrees", () => {
  const url = new URL("https://fundpilot.example/api/fixture-opaque-marker/programs/" + projectId + "?token=private-query");
  const secret = "opaque-field-marker";
  const results = projectAssociations({
    [secret]: { project: saved }, credential: { project: saved },
    result: { id: projectId, operatorId, unrelated: "private-body" },
  }, { ...context, url, kind: "SERVER_PROJECT_JSON" });
  assert.equal(results.length, 2);
  assert.equal(results.find(({ authoritative }) => authoritative).endpointPath, "/api/:segment/programs/" + projectId);
  const serialized = JSON.stringify(results);
  for (const marker of [secret, "credential", "fixture-opaque-marker", "private-query", "private-body"]) {
    assert.ok(!serialized.includes(marker));
  }
});

test("parses Flight model rows from bytes without treating embedded text as model data", () => {
  const mixed = "Łódź\nb:" + JSON.stringify({ project: { id: projectId, operatorId: "4202" } }) + "\n";
  const row = "c:" + JSON.stringify({ project: saved }) + "\n";
  const stream = ":HL[\"/example.css\",\"style\"]\n" + "0:T" + Buffer.byteLength(mixed).toString(16) + "," + mixed + row;
  assert.deepEqual(flightDocuments(stream), [{ value: { project: saved }, path: "$.rows[c]" }]);
});

test("a review map leaves missing or competing target claims for a human", () => {
  const row = { sourceProjectKey: "test-project", sourceOperatorKey: "test-operator", targetOperatorId: operatorId };
  const candidate = { id: projectId, exists: true, identityMatches: true, ownership: "UNKNOWN" };
  const [unique, competing, conflict, unavailable] = projectMapReview([
    { ...row, candidates: [candidate] },
    { ...row, candidates: [candidate, { ...candidate, id: "4102" }] },
    { ...row, candidates: [{ ...candidate, ownership: "MISMATCH" }] },
    { ...row, targetProjectId: projectId },
  ]);
  assert.deepEqual([unique, competing, conflict, unavailable].map(({ targetProjectId, confirmed }) =>
    [targetProjectId, confirmed]), [[projectId, false], [null, false], [null, false], [null, false]]);
});
