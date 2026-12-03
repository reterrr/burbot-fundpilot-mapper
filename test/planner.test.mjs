import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import { normalizeBurbotState } from "../src/burbot/normalizer.mjs";
import { buildMigrationPlan } from "../src/migration/planner.mjs";

const fixture = JSON.parse(
  await readFile(new URL("./fixtures/synthetic-workspace.json", import.meta.url), "utf8"),
);
const byId = (plan, id) => plan.operations.find((operation) => operation.id === id);
const byType = (plan, type) => plan.operations.filter((operation) => operation.entityType === type);
const object = (state, id) => state.objects.find((row) => row.id === id);

test("plans an empty state without requiring optional collections", () => {
  const { plan, summary } = buildMigrationPlan({ version: 1, revision: 0, objects: [], rules: [] });
  assert.deepEqual(plan.operations, []);
  assert.deepEqual(plan.missingReferences, []);
  assert.ok(Object.values(summary.counts).every((count) => count === 0));
});

test("groups compatible NIPs and preserves every source operator ID, source, and contact", () => {
  const { operators, duplicateCandidates } = normalizeBurbotState(fixture);
  assert.equal(operators.length, 2);
  const [operator] = operators;
  assert.equal(operator.nip, "0123456789");
  assert.deepEqual(operator.sourceObjectIds, ["operator-a", "operator-a-alias"]);
  assert.equal(operator.originalSource.url, "https://operator-a.example.test/about");
  assert.equal(operator.email, "kontakt@operator-a.example.test");
  assert.equal(operator.phone, "+48 000 000 101");
  assert.ok(
    operator.contacts.some((contact) => contact.value === "legacy@operator-a.example.test"),
  );
  assert.deepEqual(duplicateCandidates[0], {
    entityType: "OPERATOR",
    basis: "NIP",
    sourceObjectIds: ["operator-a", "operator-a-alias"],
    resolution: "GROUPED_BY_NIP",
  });
});

test("keeps name-only matches distinct and blocks conflicting names on the same NIP", () => {
  const { plan } = buildMigrationPlan({
    version: 1,
    revision: 1,
    rules: [],
    objects: [
      { id: "name-one", type: "operator", values: { name: "Example Operator" } },
      {
        id: "name-two",
        type: "operator",
        values: { name: "  example  operator", nip: "9876543210" },
      },
      { id: "wrong-nip-one", type: "operator", values: { name: "Entity A", nip: "0123456789" } },
      { id: "wrong-nip-two", type: "operator", values: { name: "Entity B", nip: "012-345-67-89" } },
    ],
  });
  assert.equal(byType(plan, "OPERATOR").length, 4);
  assert.equal(byId(plan, "operator:name-one").operationType, "REVIEW_REQUIRED");
  assert.equal(byId(plan, "operator:name-two").operationType, "REVIEW_REQUIRED");
  for (const id of ["wrong-nip-one", "wrong-nip-two"]) {
    assert.equal(byId(plan, `operator:${id}`).operationType, "BLOCKED");
    assert.equal(byId(plan, `operator:${id}`).blockingConflicts[0].code, "AMBIGUOUS_OPERATOR_NIP");
  }
});

test("creates distinct operator project scopes and retains recruitment relationships", () => {
  const { plan, summary } = buildMigrationPlan(fixture);
  const projectA = byId(plan, "operator_project:project-demo:operator-a");
  const projectB = byId(plan, "operator_project:project-demo:operator-b");
  assert.deepEqual(projectA.dependencies, ["operator:operator-a"]);
  assert.deepEqual(projectB.dependencies, ["operator:operator-b"]);
  assert.equal(projectB.payload.scopedOperatorAssignments[0].assignmentType, "DODATKOWY");
  assert.deepEqual(projectA.payload.recruitmentIds, ["round-demo", "round-planned"]);
  const shared = byType(plan, "SHARED_PROJECT_RELATIONSHIP")[0];
  assert.equal(shared.operationType, "REVIEW_REQUIRED");
  assert.deepEqual(shared.dependencies, [projectA.id, projectB.id]);
  assert.equal(shared.payload.optional, true);

  const round = byId(plan, "recruitment:round-demo");
  assert.equal(round.payload.projectId, "project-demo");
  assert.equal(round.payload.operatorProjectOperationId, projectA.id);
  assert.equal(round.payload.mainOperatorId, "operator-a");
  assert.ok(
    round.payload.operatorAssignments.some(
      (row) => row.operatorId === "operator-a-alias" && row.canonicalOperatorId === "operator-a",
    ),
  );
  assert.ok(
    round.payload.operatorAssignments.some(
      (row) => row.operatorId === "operator-b" && row.assignmentType === "DODATKOWY",
    ),
  );
  assert.equal(
    byId(plan, "recruitment:round-planned").payload.operatorProjectOperationId,
    projectB.id,
  );
  assert.equal(summary.counts.blockingMappingIssues, 0);
});

test("keeps exact timing, planned bounds, source identifiers, and closing fields distinct", () => {
  const { recruitments } = normalizeBurbotState(fixture);
  const [confirmed, planned] = recruitments;
  assert.deepEqual(confirmed.dates.exact, {
    startDate: "2027-01-11",
    startTime: "09:15",
    endDate: "2027-01-28",
    endTime: "16:30",
  });
  assert.equal(confirmed.identifiers.official, "DEMO/N/01");
  assert.equal(confirmed.identifiers.external, "Nabór przykładowy 1");
  assert.equal(confirmed.closing.continuous, false);
  assert.equal(confirmed.closing.status, "Do wyczerpania środków");
  assert.equal(planned.sourceType, "nabor");
  assert.equal(planned.identifiers.official, null);
  assert.ok(Object.values(planned.dates.exact).every((value) => value === null));
  assert.equal(planned.dates.planned.start.from.date, "2027-02-01");
  assert.equal(planned.dates.planned.start.to.date, "2027-02-15");
  assert.equal(planned.dates.planned.start.legacy.week, 2);
  assert.equal(planned.dates.planned.end.to.quarter, 3);
  assert.equal(planned.operatorAssignments[0].assignmentType, "GLOWNY");

  const old = structuredClone(fixture);
  object(old, "round-demo").values.dataRozpoczeciaDo = "2027-01-13";
  const [legacy] = normalizeBurbotState(old).recruitments;
  assert.equal(legacy.dates.exact.startDate, null);
  assert.deepEqual(legacy.dates.legacyRanges.start, { from: "2027-01-11", to: "2027-01-13" });
});

test("retains funding variants with service references and canonical geography inclusion and exclusion", () => {
  const { plan } = buildMigrationPlan(fixture);
  assert.equal(byType(plan, "FUNDING_VARIANT").length, 2);
  const funding = byId(plan, "funding_variant:funding-micro");
  assert.equal(funding.operationType, "REVIEW_REQUIRED");
  assert.deepEqual(
    [funding.payload.subsidyPercent.min, funding.payload.subsidyPercent.max],
    [65, 80],
  );
  assert.equal(funding.payload.applicantCategory, "ENTERPRISE");
  assert.equal(funding.payload.ownContribution.form, "WAGES");
  assert.equal(funding.payload.capsPln.perPerson, 5000);
  assert.equal(funding.payload.serviceCategory.label, "Szkolenia");
  assert.equal(funding.payload.sourceFields.manual_calculation_required, true);
  const ngo = byId(plan, "funding_variant:funding-ngo");
  assert.deepEqual(
    [ngo.payload.companySize, ngo.payload.subsidyPercent.exact, ngo.payload.capsPln.perPerson],
    ["NGO", 85, 0],
  );
  const include = byId(plan, "geography:geo-include");
  const exclude = byId(plan, "geography:geo-exclude");
  assert.deepEqual([include.payload.role, include.payload.terytCode], ["OBEJMUJE", "08"]);
  assert.ok(include.dependencies.includes("operator_project:project-demo:operator-a"));
  assert.deepEqual([exclude.payload.role, exclude.payload.terytCode], ["WYKLUCZA", "1816"]);
  assert.deepEqual(
    [
      byId(plan, "geography:geo-nuts").payload.terytCode,
      byId(plan, "geography:geo-nuts").payload.nutsCode,
    ],
    [null, "PL821"],
  );
});

test("preserves conditional and no-template requirements and reuses a physical file across requirements", () => {
  const { plan, summary } = buildMigrationPlan(fixture);
  const files = byType(plan, "PHYSICAL_FILE");
  assert.equal(files.length, 1);
  const [file] = files;
  assert.equal(file.sourceRowId, "file-demo");
  const conditional = byId(plan, "document_requirement:requirement-form");
  assert.equal(conditional.payload.condition, "Gdy wniosek składa pełnomocnik.");
  assert.equal(conditional.payload.signatureRequirement, "REQUIRED_FILE");
  assert.equal(conditional.payload.versionLabel, "demo v2");
  assert.equal(conditional.payload.originalFileSourceId, "file-demo");
  assert.equal(conditional.dependencies.filter((id) => id === file.id).length, 1);
  assert.deepEqual(byId(plan, "document_requirement:requirement-info").payload.fileOperationIds, [
    file.id,
  ]);

  const proof = byId(plan, "document_requirement:requirement-proof");
  assert.equal(proof.payload.fulfillmentMode, "WITHOUT_OPERATOR_TEMPLATE");
  assert.equal(proof.payload.originalFileSourceId, null);
  assert.equal(proof.payload.deliveryStage, "Rozliczenie");
  assert.equal(proof.payload.responsibility, "CLIENT");
  assert.ok(proof.payload.requiredEvidence);
  assert.deepEqual(proof.payload.fileOperationIds, []);
  assert.equal(summary.counts.requirementsWithoutTemplates, 2);
});

test("reports dangling references and blocks dependents without introducing dangling operations", () => {
  const invalid = structuredClone(fixture);
  object(invalid, "round-demo").values.project_id = "missing-project";
  invalid.operatorAssignments.find((row) => row.id === "assignment-round-a").operatorId =
    "missing-operator";
  invalid.financingRules.find((row) => row.id === "funding-micro").service_category_id =
    "missing-service";
  invalid.documentRequirements.find(
    (row) => row.id === "requirement-form",
  ).original_file_source_id = "missing-file";
  const { plan, summary } = buildMigrationPlan(invalid);
  assert.deepEqual(plan.missingReferences.map((issue) => issue.targetId).sort(), [
    "missing-file",
    "missing-operator",
    "missing-project",
    "missing-service",
  ]);
  assert.equal(summary.counts.missingReferences, 4);
  assert.equal(byId(plan, "recruitment:round-demo").operationType, "BLOCKED");
  assert.equal(
    byId(plan, "recruitment_conditions:round-demo").blockingConflicts[0].code,
    "BLOCKED_DEPENDENCY",
  );
  assert.equal(byId(plan, "document_requirement:requirement-form").operationType, "BLOCKED");
  const ids = new Set(plan.operations.map((operation) => operation.id));
  for (const operation of plan.operations)
    assert.ok(operation.dependencies.every((id) => ids.has(id)));
});

test("uses stable keys for legacy rows and flags repeated source identities", () => {
  const snapshot = structuredClone(fixture);
  snapshot.documentRequirements.push({
    objectId: "round-planned",
    document_type_key: "old-catalog-row",
    requirement: "INFORMATIONAL",
  });
  snapshot.financingRules.push(structuredClone(snapshot.financingRules[0]));
  const { plan } = buildMigrationPlan(snapshot);
  const legacy = byType(plan, "DOCUMENT_REQUIREMENT").find(
    (operation) => operation.payload.label === "old-catalog-row",
  );
  assert.equal(legacy.sourceRowId, null);
  assert.match(legacy.sourceRowKey, /^legacy:[a-f0-9]{64}$/u);
  assert.equal(byType(plan, "FUNDING_VARIANT").length, 2);
  assert.equal(byId(plan, "funding_variant:funding-micro").operationType, "BLOCKED");
  assert.ok(
    plan.blockingIssues.some(
      (issue) => issue.code === "DUPLICATE_SOURCE_ID" && issue.occurrences === 2,
    ),
  );
});

test("generates deterministic plans with dependency ordering and leaves the input untouched", () => {
  const input = structuredClone(fixture);
  const snapshot = JSON.stringify(input);
  const first = buildMigrationPlan(input);
  assert.equal(JSON.stringify(input), snapshot);
  assert.ok(!JSON.stringify(first.plan).includes("synthetic-selector-only-marker"));
  for (const value of Object.values(input)) if (Array.isArray(value)) value.reverse();
  assert.deepEqual(buildMigrationPlan(input), first);
  const emitted = new Set();
  for (const operation of first.plan.operations) {
    assert.ok(!emitted.has(operation.id));
    assert.ok(operation.dependencies.every((dependency) => emitted.has(dependency)));
    emitted.add(operation.id);
  }
});
