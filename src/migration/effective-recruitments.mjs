import { canonicalJson, normalized, supplied, webUrl } from "./support.mjs";
import { decimal } from "./funding-mapping.mjs";
import { geographicIdentity } from "./geography-mapping.mjs";

const collections = {
  fundingVariants: "financingRules", geographies: "geographies",
  physicalFiles: "fileSources", documentRequirements: "documentRequirements",
};
const conditions = {
  eligibleEntities: "eligible_entities", fundingConditions: "funding_conditions",
  fundingRules: "funding_rules", applicationInstructions: "application_instructions",
  fundingVerifiedAt: "funding_verified_at", fundingVerificationUrl: "funding_verification_url",
  aidBasis: "aid_basis",
};
const inheritedKey = (recruitment, key) => JSON.stringify([recruitment, "inherited", key]);
const ignoredFields = new Set(["id", "objectId", "variant_no", "importKey", "evidence", "source_references"]);
const specified = (value) => typeof value === "string" ? Boolean(value.trim()) : supplied(value);

function byOwner(rows) {
  const result = new Map();
  for (const row of rows) {
    const group = result.get(row.sourceObjectId) ?? [];
    group.push(row);
    result.set(row.sourceObjectId, group);
  }
  return (key) => result.get(key) ?? [];
}

function fundingKey(row) {
  // Terms, caps, contribution rules and notes all distinguish a financing variant.
  const values = Object.fromEntries(Object.entries(row.sourceFields).filter(([field, value]) =>
    specified(value) && !ignoredFields.has(field) && !field.startsWith("copiedFrom") && field !== "copiedAt")
    .map(([field, value]) => [field, /^(?:refund_percent|own_contribution_percent|max_.*_pln)/u.test(field)
      ? decimal(value) ?? value : typeof value === "string" ? value.trim() : value]));
  return canonicalJson(values);
}

function fileKey(row) {
  const { sha256, sizeBytes } = row.sourceFields;
  const digest = typeof sha256 === "string" && /^[a-f0-9]{64}$/iu.test(sha256) ? sha256.toLowerCase() : null;
  const url = webUrl(row.url);
  if (!url) return row.key;
  url.hash = "";
  return canonicalJson([digest ?? url.href, row.fileType?.toUpperCase().replace(/^JPEG$/u, "JPG"), sizeBytes ?? null]);
}

function geographyKey(row, scope) {
  const identity = geographicIdentity(row);
  if (identity) return canonicalJson([scope, identity.code]);
  return canonicalJson([scope, row.type, row.terytCode ?? row.nutsCode ?? row.legacyValue ?? row.key]);
}

function documentKey(row) {
  // A label alone is insufficient to identify a document or its file.
  const { label, purpose, requirement, condition, fulfillmentMode, signatureRequirement,
    deliveryStage, responsibility, requiredEvidence, originalFileSourceId, sourceFileSourceIds,
    sourceUrl, sourceDescription, versionLabel } = row;
  return canonicalJson([normalized(label), purpose, requirement, condition, fulfillmentMode, signatureRequirement,
    deliveryStage, responsibility, requiredEvidence, originalFileSourceId, [...sourceFileSourceIds].sort(),
    sourceUrl, sourceDescription, versionLabel]);
}

function mergeRows(recruitment, groups, identity, origin, { overrideKey = (row) => row.importKey } = {}) {
  const selected = [], bySemantic = new Map(), overrides = new Map(), bySource = new Map();
  for (const [level, rows] of groups.entries()) {
    for (const row of rows) {
      const semantic = identity(row);
      const match = overrideKey(row);
      const override = overrides.get(match);
      const equivalent = bySemantic.get(semantic);
      const winner = equivalent ?? (override?.level < level ? override : undefined);
      const key = row.sourceObjectId === recruitment ? row.key : inheritedKey(recruitment, row.key);
      const source = origin(row);
      if (winner) {
        winner.row.sourceOrigins.push({ ...source, disposition: equivalent ? "EQUIVALENT" : "OVERRIDDEN" });
        winner.row.equivalentRowKeys.push(key);
        if (match && !overrides.has(match)) overrides.set(match, winner);
        bySource.set(row.key, winner.row.key);
        continue;
      }
      const effective = { ...row, key, sourceObjectId: recruitment, sourceOrigins: [{ ...source, disposition: "SELECTED" }],
        equivalentRowKeys: [] };
      const entry = { row: effective, level };
      selected.push(effective);
      bySemantic.set(semantic, entry);
      if (match && !overrides.has(match)) overrides.set(match, entry);
      bySource.set(row.key, key);
    }
  }
  return { selected, bySource };
}

export function buildEffectiveModel(model) {
  const projectIndex = new Map(model.projects.map((project) => [project.sourceObjectId, project]));
  const operatorIndex = new Map(model.operators.flatMap((operator) =>
    operator.sourceObjectIds.map((id) => [id, operator.sourceObjectId])));
  const canonicalOperator = (id) => operatorIndex.get(id) ?? id;
  const objects = new Map([...model.projects, ...model.recruitments, ...model.operators.flatMap((operator) => operator.sources)]
    .map((object) => [object.sourceObjectId, object]));
  const recoveredKeys = new Set((model.recoveredDependencies ?? []).map(({ key }) => key));
  const ownerRows = Object.fromEntries(Object.keys(collections).map((collection) => [collection, byOwner(model[collection])]));
  const effective = Object.fromEntries(Object.keys(collections).map((collection) => [collection, []]));
  const rowsUsed = new Set();
  const effectiveRecruitments = [];
  const inheritanceLosses = [];
  const issues = [...model.issues];
  const rowIssues = new Map();
  for (const issue of model.issues) {
    const id = canonicalJson([issue.collection, issue.sourceRowKey]);
    const existing = rowIssues.get(id) ?? [];
    existing.push(issue);
    rowIssues.set(id, existing);
  }

  function sourceOf(row, kind, collection) {
    const object = objects.get(row.sourceObjectId);
    return { kind, objectKey: row.sourceObjectId, rowKey: row.key, importKey: row.importKey,
      url: row.url ?? row.sourceUrl ?? object?.originalSource.url,
      originalValues: model.rawRow(collection, row.key) ?? row.sourceFields };
  }

  const recruitments = model.recruitments.map((round) => {
    const id = round.sourceObjectId, project = projectIndex.get(round.projectId);
    const origin = (collection) => (row) => sourceOf(row, row.sourceObjectId === id ? "RECRUITMENT" :
      row.sourceObjectId === round.projectId ? "PROJECT" : "OPERATOR", collection);
    const roundMain = round.operatorAssignments.filter(({ assignmentType }) => assignmentType === "GLOWNY");
    const projectMain = project?.operatorAssignments.filter(({ assignmentType }) => assignmentType === "GLOWNY") ?? [];
    const main = roundMain.length === 1 && projectMain.length === 1 &&
      canonicalOperator(roundMain[0].operatorId) === canonicalOperator(projectMain[0].operatorId) &&
      operatorIndex.has(roundMain[0].operatorId) ? roundMain[0].operatorId : null;
    const operatorAliases = main ? model.operators.find((operator) => operator.sourceObjectId === canonicalOperator(main))?.sourceObjectIds ?? [] : [];
    const groups = (collection) => [ownerRows[collection](id), ownerRows[collection](round.projectId)];
    const effectiveConditions = {}, conditionOrigins = {};
    for (const [field, raw] of Object.entries(conditions)) {
      const own = round.sourceFields[raw], parent = project?.sourceFields[raw];
      if (!specified(own) && !specified(parent)) continue;
      const chosen = specified(own) ? round : project;
      effectiveConditions[field] = chosen.sourceFields[raw];
      conditionOrigins[field] = { kind: chosen === round ? "RECRUITMENT" : "PROJECT",
        objectKey: chosen.sourceObjectId, field: raw, originalValue: chosen.sourceFields[raw] };
      if (chosen === round && specified(parent) && canonicalJson(own) !== canonicalJson(parent)) {
        conditionOrigins[field].overrides = { objectKey: project.sourceObjectId, originalValue: parent };
      }
    }

    const [roundFiles, projectFiles] = groups("physicalFiles");
    const confirmedSources = new Set([...roundFiles, ...projectFiles].map(fileKey));
    const operatorFiles = operatorAliases.flatMap(ownerRows.physicalFiles).filter((file) => confirmedSources.has(fileKey(file)));
    const files = mergeRows(id, [roundFiles, projectFiles, operatorFiles], fileKey, origin("fileSources"), { overrideKey: () => null });
    const referenced = (key) => files.bySource.get(key) ?? key;
    const linkedDocument = (row) => ({ ...row,
      originalFileSourceId: referenced(row.originalFileSourceId),
      sourceFileSourceIds: [...new Set(row.sourceFileSourceIds.map(referenced))],
    });
    const operatorTemplates = operatorAliases.flatMap(ownerRows.documentRequirements).filter((row) =>
      row.originalFileSourceId && files.bySource.has(row.originalFileSourceId));
    const docs = mergeRows(id, [...groups("documentRequirements"), operatorTemplates]
      .map((rows) => rows.map(linkedDocument)), documentKey, origin("documentRequirements"));
    const funding = mergeRows(id, groups("fundingVariants"), fundingKey, origin("financingRules"));
    const withGeographyScope = (row) => {
      const assignments = row.sourceObjectId === id ? round.operatorAssignments : project.operatorAssignments;
      const scoped = row.operatorId ? canonicalOperator(row.operatorId) :
        !row.sourceFields.operator && assignments.length === 1 ? canonicalOperator(assignments[0].operatorId) : null;
      const mainScope = !!main && scoped === canonicalOperator(main) &&
        assignments.some(({ operatorId }) => canonicalOperator(operatorId) === scoped);
      return { ...row, mainScope, scopeKey: [mainScope, scoped ?? row.sourceObjectId, row.sourceFields.operator ?? null] };
    };
    const geoScope = (row) => row.mainScope ? [true, canonicalOperator(main)] : row.scopeKey;
    const geo = mergeRows(id, groups("geographies").map((rows) => rows.map(withGeographyScope)),
      (row) => [geographyKey(row, geoScope(row)), row.role], origin("geographies"), {
      overrideKey: (row) => geographyKey(row, geoScope(row)),
    });

    const effectiveRows = { fundingVariants: funding.selected, geographies: geo.selected,
      physicalFiles: files.selected, documentRequirements: docs.selected };
    for (const [collection, rows] of Object.entries(effectiveRows)) {
      for (const row of rows) {
        const [selected, ...others] = row.sourceOrigins;
        for (const item of [selected, ...others]) rowsUsed.add(canonicalJson([collection, item.rowKey]));
        for (const issue of rowIssues.get(canonicalJson([collections[collection], selected.rowKey])) ?? []) {
          if (selected.rowKey !== row.key) issues.push({ ...issue, sourceObjectId: id, sourceRowKey: row.key,
            inheritedFrom: selected.objectKey });
        }
      }
      effective[collection].push(...rows);
    }
    effectiveRecruitments.push({ recruitmentKey: id, projectKey: round.projectId,
      mainOperatorKey: main, conditions: effectiveConditions, conditionOrigins, ...effectiveRows,
      ...(recoveredKeys.has(round.projectId) && { projectDetailsAvailable: false }) });
    return { ...round, conditions: { ...round.conditions, ...effectiveConditions }, conditionOrigins };
  });

  for (const collection of Object.keys(collections)) {
    for (const row of model[collection]) {
      if (rowsUsed.has(canonicalJson([collection, row.key]))) continue;
      const source = sourceOf(row, projectIndex.has(row.sourceObjectId) ? "PROJECT" : "OPERATOR", collections[collection]);
      if (collection === "physicalFiles") effective.physicalFiles.push({ ...row, unplaced: true, sourceOrigins: [source] });
      inheritanceLosses.push({ code: "RECRUITMENT_PLACEMENT_UNCONFIRMED", collection, source,
        message: "Nie potwierdzono przypisania tej pozycji do naboru FundPilot." });
    }
  }
  for (const project of model.projects.filter(({ recruitmentIds }) => !recruitmentIds.length)) {
    const values = Object.fromEntries(Object.values(conditions)
      .filter((field) => specified(project.sourceFields[field])).map((field) => [field, project.sourceFields[field]]));
    if (Object.keys(values).length) inheritanceLosses.push({ code: "PROJECT_CONDITIONS_WITHOUT_RECRUITMENT",
      source: { kind: "PROJECT", objectKey: project.sourceObjectId, url: project.originalSource.url, originalValues: values },
      message: "Warunki projektu zachowano w raporcie. Projekt nie wskazuje naboru w przekazanym pliku." });
  }
  return { ...model, ...effective, issues, recruitments, effectiveRecruitments, inheritanceLosses };
}
