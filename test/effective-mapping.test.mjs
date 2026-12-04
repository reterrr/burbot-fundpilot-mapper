import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { normalizePortable } from "../src/burbot/portable.mjs";
import { mapOperation } from "../src/migration/mapping.mjs";
import { buildPlan } from "../src/migration/planner.mjs";
import { loadRegistry } from "../src/migration/registry.mjs";
import { migrate } from "../src/migration/run.mjs";

const fixture = new URL("fixtures/portable-workspace.json", import.meta.url);
const input = () => readFile(fixture, "utf8").then(JSON.parse);
const find = (plan, type, predicate = () => true) =>
  plan.operations.find((row) => row.entityType === type && predicate(row));
const mapper = (plan) => (row) => mapOperation(row, new Map(plan.operations.map((entry) => [entry.id, entry])));
const partner = { key: "partner", type: "operator", data: { name: "Operator partnerski" } };
const partnerAssignment = { key: "partner-relationship", operator: { $ref: partner.key }, operator_type: "DODATKOWY" };

test("Portable rows inherit by source scope, preserve both origins and override by stable key", async () => {
  const exportJson = await input();
  const [round, operator, project] = exportJson.objects;
  project.data.eligible_entities = "Domyślna grupa";
  project.data.application_instructions = "Złóż wniosek w systemie.";
  project.data.funding_verified_at = "2026-07-07";
  round.data.application_instructions = "  ";
  project.operators.push(partnerAssignment);
  exportJson.objects.push(partner);

  const firstVariant = round.financing[0];
  const duplicate = { ...structuredClone(round.financing[1]), key: "project-small-variant" };
  project.financing = [duplicate,
    { ...structuredClone(firstVariant), data: { refund_percent: 66 } },
    { key: "different-limit", company_size: "SMALL", data: { refund_percent: 60, max_amount_pln: 12000 } }];
  project.files = [{ ...structuredClone(round.files[0]), key: "shared-original" },
    { ...structuredClone(round.files[1]), key: "shared-requirement", source_files: ["shared-original"] }];
  operator.files = [{ ...structuredClone(round.files[0]), key: "scoped-operator-form" },
    { key: "unplaced-operator-requirement", without_template: true, metadata: { display_name: "Bez przypisania",
      client_requirement: "Informacyjny" } }];
  project.geography = [
    { ...round.geography[0], key: "project-inclusion" },
    { ...round.geography[1], key: "project-exclusion", role: "OBEJMUJE" },
    { key: "partner-area", type: "WOJEWODZTWO", role: "WYKLUCZA", name: "lubuskie", terytCode: "08",
      operator: { $ref: partner.key } },
  ];
  exportJson.objects.push({ ...structuredClone(project), key: "standalone",
    data: { ...project.data, name: "Projekt bez naboru" }, geography: [], files: [],
    financing: [{ key: "standalone-funding", company_size: "MICRO", data: { refund_percent: 40 } }] });

  const { plan } = buildPlan(normalizePortable(exportJson));
  const map = mapper(plan);
  const [effective] = plan.effectiveRecruitments;
  assert.equal(plan.effectiveRecruitments.length, 1);
  assert.equal(plan.operations.filter(({ entityType, sourceObjectId }) =>
    entityType === "OPERATOR_PROJECT" && sourceObjectId === project.key).length, 1);
  assert.equal(find(plan, "OPERATOR_PROJECT", (row) => row.sourceObjectId === project.key).payload.scopedOperatorId, operator.key);
  assert.equal(effective.conditions.eligibleEntities, round.data.eligible_entities);
  assert.equal(effective.conditionOrigins.eligibleEntities.overrides.originalValue, project.data.eligible_entities);
  assert.equal(effective.conditions.applicationInstructions, project.data.application_instructions);
  assert.equal(effective.conditionOrigins.applicationInstructions.kind, "PROJECT");
  const conditions = map(find(plan, "RECRUITMENT_CONDITIONS"));
  assert.equal(conditions.fields.application, project.data.application_instructions);
  assert.ok(conditions.unsupported.some(({ field }) => field === "funding_verified_at"));

  assert.equal(effective.fundingVariants.length, 3);
  assert.deepEqual(effective.fundingVariants.find(({ importKey }) => importKey === firstVariant.key).sourceOrigins
    .map(({ kind, disposition }) => [kind, disposition]), [["RECRUITMENT", "SELECTED"], ["PROJECT", "OVERRIDDEN"]]);
  assert.equal(effective.fundingVariants.find(({ importKey }) => importKey === "small-general").sourceOrigins[1].disposition, "EQUIVALENT");
  assert.equal(effective.physicalFiles.length, 1);
  const asset = effective.physicalFiles[0];
  assert.deepEqual(asset.sourceOrigins.map(({ kind }) => kind), ["RECRUITMENT", "PROJECT", "OPERATOR"]);
  assert.equal(effective.documentRequirements.length, 2);
  assert.equal(effective.documentRequirements.find(({ fulfillmentMode }) => fulfillmentMode === "OPERATOR_TEMPLATE").originalFileSourceId, asset.key);
  assert.deepEqual(effective.documentRequirements.find(({ fulfillmentMode }) => fulfillmentMode === "WITHOUT_OPERATOR_TEMPLATE").sourceFileSourceIds, [asset.key]);
  assert.ok(plan.inheritanceLosses.some(({ source }) => source.importKey === "unplaced-operator-requirement"));
  assert.ok(plan.inheritanceLosses.some(({ source }) => source.importKey === "standalone-funding"));
  assert.ok(plan.inheritanceLosses.some(({ code, source }) =>
    code === "PROJECT_CONDITIONS_WITHOUT_RECRUITMENT" && source.objectKey === "standalone"));
  assert.notEqual(find(plan, "OPERATOR_PROJECT", (row) => row.sourceObjectId === "standalone").operationType, "BLOCKED");

  const area = find(plan, "GEOGRAPHY", (row) => row.payload.importKey === "excluded-region");
  assert.equal(map(area).fields.role, "WYKLUCZA");
  assert.equal(area.payload.sourceOrigins[1].disposition, "OVERRIDDEN");
  const scoped = find(plan, "GEOGRAPHY", (row) => row.payload.importKey === "partner-area");
  assert.equal(map(scoped).skipped, true);
  assert.equal(map(scoped).blocking.length, 0);
});

test("whole-voivodeship NUTS conversion requires an exact boundary and unambiguous owner", async () => {
  const exportJson = await input();
  const [round, , project] = exportJson.objects;
  round.geography = [
    { key: "region", name: "województwo podkarpackie", role: "OBEJMUJE", nutsCode: "PL82" },
    { key: "subregion", name: "rzeszowski", role: "OBEJMUJE", nutsCode: "PL823", type: "PODREGION" },
    { key: "split", name: "mazowieckie", role: "OBEJMUJE", nutsCode: "PL92" },
    { key: "inconsistent", name: "mazowieckie", role: "OBEJMUJE", nutsCode: "PL81" },
    { key: "unresolved", name: "lubuskie", role: "OBEJMUJE", nutsCode: "PL43", operator: "missing" },
  ];
  project.operators.push(partnerAssignment);
  project.geography = [{ key: "unscoped-project", name: "lubuskie", role: "OBEJMUJE", nutsCode: "PL43" }];
  exportJson.objects.push(partner);
  const { plan } = buildPlan(normalizePortable(exportJson));
  const map = mapper(plan);
  const row = (key) => find(plan, "GEOGRAPHY", (entry) => entry.payload.importKey === key);
  assert.deepEqual(map(row("region")).fields, { name: "podkarpackie", code: "18", role: "OBEJMUJE" });
  assert.equal(map(row("region")).conversion.sourceNuts, "PL82");
  for (const key of ["subregion", "split", "inconsistent", "unresolved", "unscoped-project"]) {
    assert.equal(map(row(key)).skipped, true, key);
    assert.deepEqual(map(row(key)).fields, {});
  }
});

test("financing proposals choose only explicit values and preserve conditions and actual limits", async () => {
  const exportJson = await input();
  const [round] = exportJson.objects;
  const variants = [
    ["exact", { refund_percent: 0 }, 0, "refund_percent", true],
    ["base", { refund_percent_base: 50, refund_percent_standard: 55, refund_percent_max: 70,
      conditional_rates: "70% dla grupy priorytetowej", max_amount_pln: 4000, max_per_person_pln: 500,
      max_service_value_pln: 6600, own_contribution_percent_min: 12, notes: "Oryginalna notatka." },
      50, "refund_percent_base", false],
    ["standard", { refund_percent_standard: 55, refund_percent_min: 45 }, 55, "refund_percent_standard", false],
    ["min", { refund_percent_min: 45, refund_percent_avg: 50 }, 45, "refund_percent_min", false],
    ["avg", { refund_percent_avg: 58, refund_percent_max: 70 }, 58, "refund_percent_avg", false],
    ["max", { refund_percent_max: 75 }, 75, "refund_percent_max", false],
    ["conditional-exact", { refund_percent: 70, notes: "70% tylko dla grupy priorytetowej." }, 70, "refund_percent", false],
    ["invalid", { refund_percent: true, refund_percent_max: 120 }, undefined, undefined, false],
  ];
  round.financing = variants.map(([key, data]) => ({ key, company_size: "MICRO", data }));
  const { plan } = buildPlan(normalizePortable(exportJson));
  const map = mapper(plan);
  for (const [key, , rate, sourceField, fixed] of variants) {
    const mapped = map(find(plan, "FUNDING_VARIANT", (row) => row.payload.importKey === key));
    assert.equal(mapped.fields.rate, rate, key);
    assert.equal(mapped.conversion.universallyApplicable, fixed, key);
    assert.equal(mapped.conversion.selected?.sourceField, sourceField, key);
    assert.equal(mapped.blocking.some(({ code }) => code === "FUNDING_RATE_UNREPRESENTABLE"), !fixed, key);
    if (key === "base") {
      assert.equal(mapped.fields.companyCap, 4000);
      assert.equal(mapped.fields.personCap, 500);
      assert.match(mapped.fields.notes, /50%.*stawka bazowa.*70%.*grupy priorytetowej.*12%.*6600 PLN.*Oryginalna notatka/u);
    } else {
      assert.equal(mapped.fields.companyCap, undefined);
      assert.equal(mapped.fields.personCap, undefined);
    }
    if (key === "max") assert.match(mapped.fields.notes, /75% \(warunkowa górna granica\)/u);
  }
});

test("plan reports a blocked financing write as a partial proposal alongside an independent waiting document", async (t) => {
  const exportJson = await input();
  const [round, operator, project] = exportJson.objects;
  project.data.funding_rules = "Warunki projektu";
  delete round.data.funding_conditions;
  project.files = [structuredClone(round.files[1])];
  delete project.files[0].source_files;
  project.files[0].source_page = "not-in-export";
  round.files = [];
  round.financing = [{ key: "max-only-variant", company_size: "SMALL", data: { refund_percent_max: 70 },
    evidence: { value: [{ source: "public-rules", char_start: 2, char_end: 5 }] } }];
  operator.data.website = round.source_url;
  operator.contacts.push({ key: "alternate", kind: "EMAIL", value: "inne@operator.example" });
  delete round.data.dataRozpoczeciaOd;
  delete round.data.dataZakonczeniaDo;
  round.data.planned_start_low_date = "2030-01-01";
  round.data.planned_end_ceil_date = "2030-05-01";

  const directory = await mkdtemp(join(tmpdir(), "mapper-effective-"));
  const registry = await loadRegistry(directory, "fixture");
  t.after(async () => { registry.close(); await rm(directory, { recursive: true, force: true }); });
  const plan = buildPlan(normalizePortable(exportJson)).plan;
  const result = await migrate({ plan, registry, mode: "plan", remote: {
    lookup: async () => ({ status: "NOT_FOUND" }),
    write: () => assert.fail("A plan cannot write to FundPilot"),
  } });
  const losses = result["mapping-losses.json"];
  const variant = losses.operations.find(({ entityType }) => entityType === "FUNDING_VARIANT");
  assert.equal(variant.status, "BLOCKED");
  assert.equal(variant.mappingCompleteness, "PARTIAL");
  assert.equal(variant.selectedTargetValues.rate, 70);
  assert.equal(variant.originalValues.data.refund_percent_max, 70);
  assert.equal(variant.originalValues.evidence.value[0].source, "public-rules");
  assert.deepEqual(variant.sourceLinks, [round.source_url]);
  const conditions = losses.operations.find(({ entityType }) => entityType === "RECRUITMENT_CONDITIONS");
  assert.equal(conditions.selectedTargetValues.aidConditions, "Warunki projektu");
  for (const field of ["startDate", "startAt", "endDate", "endAt", "closing"]) {
    assert.equal(conditions.selectedTargetValues[field], undefined);
  }
  assert.equal(conditions.sourceOrigins.fundingRules.kind, "PROJECT");
  const candidate = losses.operations.find(({ entityType }) => entityType === "OPERATOR");
  assert.equal(candidate.selectedTargetValues.website, undefined);
  assert.equal(candidate.selectedTargetValues.email, "hello@operator.example");
  assert.equal(candidate.originalValues[0].values.nip, operator.data.nip);
  assert.equal(candidate.originalValues[0].contacts.length, 3);
  assert.ok(losses.sourceIssues.some(({ field, optional }) => field === "source_page" && optional));
  assert.equal(result["reconciliation.json"].find(({ entityType }) => entityType === "DOCUMENT_REQUIREMENT").status, "WAITING");
  assert.equal(result["effective-recruitments.json"].recruitments[0].documentRequirements.length, 1);
});


test("opt-in maximum-conditional funding rate preserves source conditions and refuses unknown rates", async () => {
  const exportJson = await input();
  const [round] = exportJson.objects;
  round.financing = [
    { key: "range", company_size: "SMALL", data: {
      refund_percent_base: 50, refund_percent_standard: 70, refund_percent_max: 80,
      conditional_rates: "80% tylko po spełnieniu kryteriów", notes: "Dodatkowe warunki."
    } },
    { key: "implicit-highest", company_size: "MICRO",
      data: { refund_percent_base: 45, refund_percent_standard: 65 } },
    { key: "max-only", company_size: "LARGE",
      data: { refund_percent_max: 75, notes: "75% pod warunkiem kwalifikacji." } },
    { key: "missing", company_size: "SMALL", data: {} },
    { key: "contradiction", company_size: "SMALL",
      data: { refund_percent_base: 90, refund_percent_max: 80 } },
    { key: "invalid", company_size: "SMALL",
      data: { refund_percent_standard: 70, refund_percent_max: 120 } },
  ];
  const { plan } = buildPlan(normalizePortable(exportJson));
  const index = new Map(plan.operations.map((row) => [row.id, row]));
  const funding = (key, policy = "strict") => mapOperation(
    find(plan, "FUNDING_VARIANT", (row) => row.payload.importKey === key),
    index, { fundingRatePolicy: policy });
  const strict = funding("range");
  assert.equal(strict.fields.rate, 50);
  assert.ok(strict.blocking.some(({ code }) => code === "FUNDING_RATE_UNREPRESENTABLE"));
  const chosen = funding("range", "maximum-conditional");
  assert.equal(chosen.fields.rate, 80);
  assert.equal(chosen.conversion.rule, "MAXIMUM_CONDITIONAL_RATE");
  assert.equal(chosen.conversion.universallyApplicable, false);
  assert.equal(chosen.conversion.selected.sourceField, "refund_percent_max");
  assert.equal(chosen.blocking.length, 0);
  assert.match(chosen.fields.notes, /80%.*nie gwarantowana.*50%.*70%.*kryteriów.*Dodatkowe warunki/u);
  assert.ok(chosen.unsupported.some(({ field }) => field === "refund_percent_max"));
  assert.equal(funding("implicit-highest", "maximum-conditional").fields.rate, 65);
  assert.equal(funding("max-only", "maximum-conditional").fields.rate, 75);
  assert.equal(funding("missing", "maximum-conditional").fields.rate, undefined);
  assert.ok(funding("missing", "maximum-conditional").blocking
    .some(({ code }) => code === "FUNDING_RATE_UNREPRESENTABLE"));
  assert.ok(funding("contradiction", "maximum-conditional").blocking
    .some(({ code }) => code === "INVALID_SUBSIDY_RANGE"));
  assert.ok(funding("invalid", "maximum-conditional").blocking
    .some(({ code }) => code === "FUNDING_RATE_UNREPRESENTABLE"));
});

test("maximum-conditional policy is auditable in read-only reports", async (t) => {
  const exportJson = await input();
  const [round] = exportJson.objects;
  round.financing = [{ key: "conditional-rate", company_size: "MICRO",
    data: { refund_percent_base: 50, refund_percent_max: 80,
      notes: "80% jeśli uczestnik spełni dodatkowe warunki." } }];
  const directory = await mkdtemp(join(tmpdir(), "mapper-maximum-rate-"));
  const registry = await loadRegistry(directory, "fixture");
  t.after(async () => { registry.close(); await rm(directory, { recursive: true, force: true }); });
  const plan = buildPlan(normalizePortable(exportJson)).plan;
  const reports = await migrate({ plan, registry, mode: "plan", fundingRatePolicy: "maximum-conditional",
    remote: {
      lookup: async () => ({ status: "NOT_FOUND" }),
      write: () => assert.fail("A plan cannot write to FundPilot"),
    } });
  assert.equal(reports["summary.json"].fundingRatePolicy, "maximum-conditional");
  assert.equal(reports["summary.json"].reviewDetails.maximumConditionalRates, 1);
  const variant = reports["reconciliation.json"].find(({ entityType }) => entityType === "FUNDING_VARIANT");
  assert.equal(variant.targetFields.rate, 80);
  assert.equal(variant.conversion.rule, "MAXIMUM_CONDITIONAL_RATE");
  assert.equal(variant.mappingCompleteness, "PARTIAL");
  assert.ok(!variant.problems.some(({ code }) => code === "FUNDING_RATE_UNREPRESENTABLE"));
});
