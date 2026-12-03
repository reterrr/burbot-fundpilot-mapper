import assert from "node:assert/strict";
import { readFile, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readPortableInput, normalizePortable } from "../src/burbot/portable.mjs";
import { buildPlan } from "../src/migration/planner.mjs";
import { mapOperation } from "../src/migration/mapping.mjs";

const fixture = new URL("./fixtures/portable-workspace.json", import.meta.url);
const document = () => readFile(fixture, "utf8").then(JSON.parse);

test("native objects, row-local identities, attachments and evidence survive planning", async () => {
  const input = await document();
  const { plan, summary } = buildPlan(normalizePortable(input));
  assert.equal(summary.counts.blockingMappingIssues, 0);
  assert.equal(summary.counts.fundingVariants, 2);
  assert.equal(summary.counts.physicalFileSources, 1);
  assert.equal(summary.counts.documentRequirements, 2);
  assert.equal(summary.counts.requirementsWithoutTemplates, 1);
  assert.deepEqual(plan.provenance, input);
  assert.deepEqual(plan.serviceCategories.map((row) => row.importKey).sort(), ["counselling", "training"]);
  const find = (type) => plan.operations.find((row) => row.entityType === type);
  const geography = plan.operations.find((row) => row.entityType === "GEOGRAPHY" && row.payload.role === "OBEJMUJE").payload;
  assert.equal(geography.name, "powiat zgorzelecki");
  assert.equal(geography.terytCode, "0225");
  assert.equal(geography.operatorId, "arleg-fixture");
  assert.equal(find("FUNDING_VARIANT").payload.serviceCategory.label, "Szkolenia");
  assert.equal(find("PHYSICAL_FILE").payload.url, input.sources[1].url);
  const noTemplate = plan.operations.find((r) => r.payload.fulfillmentMode === "WITHOUT_OPERATOR_TEMPLATE");
  assert.equal(noTemplate.payload.requiredEvidence, "Karta usługi z BUR");
  assert.equal(noTemplate.payload.originalFileSourceId, null);
  assert.equal(noTemplate.payload.sourceFileSourceIds[0], find("PHYSICAL_FILE").sourceRowKey);
  const template = plan.operations.find((r) => r.payload.fulfillmentMode === "OPERATOR_TEMPLATE");
  assert.ok(template.dependencies.includes(find("PHYSICAL_FILE").id));
});

test("selected exports keep keys and block missing references without blocking an independent operator", async () => {
  const input = await document();
  const full = buildPlan(normalizePortable(input)).plan;
  input.objects.pop();
  input.sources.pop();
  const selected = buildPlan(normalizePortable(input)).plan;
  assert.ok(selected.missingReferences.some((row) => row.field === "project_id"));
  assert.ok(selected.missingReferences.some((row) => row.field === "service"));
  assert.ok(selected.missingReferences.some((row) => row.field === "source"));
  assert.equal(selected.operations.find((op) => op.entityType === "RECRUITMENT").operationType, "BLOCKED");
  const operator = selected.operations.find((op) => op.entityType === "OPERATOR");
  assert.equal(operator.id, full.operations.find((op) => op.entityType === "OPERATOR").id);
  assert.notEqual(operator.operationType, "BLOCKED");
});

test("duplicate source keys and unrepresentable ranges remain explicit", async () => {
  const input = await document();
  const [round, operator] = input.objects;
  input.objects.push(structuredClone(operator));
  round.financing[0].data.refund_percent_min = 70;
  round.financing[0].data.unmapped_cap = 19;
  round.some_new_list = ["preserved"];
  const { plan } = buildPlan(normalizePortable(input));
  assert.ok(plan.blockingIssues.some((r) => r.code === "DUPLICATE_SOURCE_ID"));
  assert.ok(plan.retainedFields.some((r) => r.field === "some_new_list"));
  const funding = plan.operations.find((r) => r.entityType === "FUNDING_VARIANT");
  const mapping = mapOperation(funding, new Map());
  assert.equal(mapping.fields.rate, 70);
  assert.equal(mapping.conversion.universallyApplicable, false);
  assert.equal(mapping.blocking[0].code, "FUNDING_RATE_UNREPRESENTABLE");
  assert.ok(mapping.unsupported.some((r) => r.field === "unmapped_cap"));
});

test("automatic selection uses the Portable v1 header rather than the filename", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mapper-input-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "ignored.json"), '{"version":1,"objects":[],"rules":[]}');
  const input = await document();
  await writeFile(join(dir, "export.json"), JSON.stringify(input));
  const selected = await readPortableInput(undefined, dir);
  assert.equal(selected.path, join(dir, "export.json"));
  assert.match(selected.fingerprint, /^[a-f0-9]{64}$/u);
  await writeFile(join(dir, "second.json"), JSON.stringify(input));
  await assert.rejects(readPortableInput(undefined, dir), /Several Portable JSON files/u);
});
