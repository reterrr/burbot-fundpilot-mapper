import { readFile } from "node:fs/promises";
import { MigrationError, normalized } from "./support.mjs";

export const entityGroups = { OPERATOR: "operators", OPERATOR_PROJECT: "projects", RECRUITMENT: "recruitments" };
const childGroups = { PHYSICAL_FILE: "physicalFiles", DOCUMENT_REQUIREMENT: "documentRequirements",
  FUNDING_VARIANT: "fundingVariants", GEOGRAPHY: "geographies" };
const childSections = [...Object.values(childGroups), "serviceCategories"];
const actions = new Set(["REUSE_AND_ENRICH", "CREATE_IF_MISSING"]);
const object = (value) => value && typeof value === "object" && !Array.isArray(value);
const key = (value) => typeof value === "string" && value.length > 0 && value.length <= 512 &&
  value.trim() === value && !/[\x00-\x1f]/u.test(value);
export const targetId = (value) => typeof value === "string" && /^[1-9]\d{0,19}$/u.test(value);
const nullableId = (value) => value === null || targetId(value);
const digest = (value) => typeof value === "string" && /^[a-f0-9]{64}$/iu.test(value);

function assertMap(condition, message) {
  if (!condition) throw new MigrationError("INVALID_MAP_FILE", message);
}

function indexed(rows, name, identity, validate) {
  assertMap(Array.isArray(rows), name + " must be an array.");
  const index = new Map();
  for (const row of rows) {
    assertMap(object(row) && validate(row), name + " contains an invalid entry.");
    const id = row[identity];
    assertMap(!index.has(id), name + " contains a duplicate " + identity + ".");
    index.set(id, row);
  }
  return index;
}

function checkPrivateData(value) {
  if (typeof value === "string") {
    assertMap(!/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b|\bBearer\s+[A-Za-z0-9_.-]{16,}/iu.test(value),
      "The map contains a credential-like value.");
  } else if (value && typeof value === "object") {
    for (const [field, child] of Object.entries(value)) {
      assertMap(!/^(?:cookies?|set[-_]?cookie|localStorage|storageState|authorization|access[-_]?token|refresh[-_]?token|token|password|secret|jwt)$/iu.test(field),
        "The map must not include authentication state or credentials.");
      checkPrivateData(child);
    }
  }
}

function operatorKeys(operation) {
  if (operation.entityType === "OPERATOR") return operation.payload.sourceObjectIds;
  return (operation.payload.operatorAssignments ?? []).filter(({ assignmentType }) => assignmentType === "GLOWNY")
    .map(({ operatorId }) => operatorId);
}

function refersToBinding(id, binding) {
  return !id || !binding.targetId || id === binding.targetId ||
    (binding.previousTargets ?? []).some(({ targetId }) => targetId === id);
}

export function sourceKeysFor(operation) {
  return operation.entityType === "OPERATOR" ? operatorKeys(operation) : [operation.sourceObjectId];
}

export function validateMapFile(document, { origin, namespace, plan, sourceFingerprint } = {}) {
  assertMap(object(document) && document.schemaVersion === 1 && document.kind === "burbot-fundpilot-identity-map",
    "Use a schemaVersion 1 Burbot–FundPilot identity map.");
  checkPrivateData(document);
  const { metadata, entities, childMappings, fundpilotSnapshot } = document;
  assertMap(object(metadata) && metadata.fundpilotOrigin === origin && metadata.namespace === namespace,
    "The map origin and namespace must match this migration.");
  assertMap(key(metadata.sourcePortableFile) && !/[\\/]/u.test(metadata.sourcePortableFile) &&
    digest(metadata.sourcePortableSha256) && metadata.sensitiveAuthIncluded !== true &&
    (metadata.snapshotDate === undefined || /^\d{4}-\d{2}-\d{2}$/u.test(metadata.snapshotDate)) &&
    (metadata.snapshotFiles === undefined || Array.isArray(metadata.snapshotFiles) && metadata.snapshotFiles.every(key)),
  "The map needs valid Portable and snapshot provenance.");
  assertMap(object(entities) && object(childMappings) && object(fundpilotSnapshot), "The map is missing its identity sections.");
  assertMap(document.policy?.duplicateTolerance === undefined || document.policy.duplicateTolerance === "ALLOW_WHEN_NO_SAFE_MATCH",
    "This identity map must use the supported duplicate-tolerant policy.");
  const institutions = indexed(fundpilotSnapshot.institutions, "Snapshot institutions", "id",
    (row) => targetId(row.id) && key(row.name));
  const projects = indexed(fundpilotSnapshot.projects, "Snapshot projects", "id",
    (row) => targetId(row.id) && institutions.has(row.institutionId) && key(row.name));
  const rounds = indexed(fundpilotSnapshot.recruitments, "Snapshot recruitments", "id",
    (row) => targetId(row.id) && institutions.has(row.institutionId) &&
      (row.programId === null || projects.has(row.programId)) && key(row.name) &&
      (row.currentRevisionId === undefined || nullableId(row.currentRevisionId)));
  assertMap(Array.isArray(document.conflicts) && document.conflicts.every((row) =>
    object(row) && key(row.code) && key(row.sourceKey)), "The map conflicts list is invalid.");
  assertMap(document.unmatchedFundpilotRoundIds === undefined ||
    Array.isArray(document.unmatchedFundpilotRoundIds) && document.unmatchedFundpilotRoundIds.every((id) => rounds.has(id)),
  "An unmatched recruitment ID is absent from the snapshot.");

  const index = new Map();
  const source = new Map();
  for (const operation of plan?.operations ?? []) if (entityGroups[operation.entityType]) {
    for (const sourceKey of sourceKeysFor(operation)) source.set(sourceKey, operation);
  }
  for (const [type, group] of Object.entries(entityGroups)) {
    const rows = indexed(entities[group], group, "sourceKey", (row) =>
      key(row.sourceKey) && key(row.sourceName) && nullableId(row.targetId) && actions.has(row.action) &&
      (row.targetName == null || key(row.targetName)) &&
      (row.previousTargets === undefined || Array.isArray(row.previousTargets) && row.previousTargets.every((previous) =>
        object(previous) && targetId(previous.targetId) && (previous.targetName == null || key(previous.targetName)))) &&
      (row.candidateExistingTargetIds === undefined ||
        Array.isArray(row.candidateExistingTargetIds) && row.candidateExistingTargetIds.every(targetId)) &&
      (type === "OPERATOR" || key(row.sourceOperatorKey) && nullableId(row.targetOperatorId)) &&
      (type !== "RECRUITMENT" || key(row.sourceProjectKey) && nullableId(row.targetProjectId)));
    index.set(type, rows);
    const snapshot = { OPERATOR: institutions, OPERATOR_PROJECT: projects, RECRUITMENT: rounds }[type];
    for (const row of rows.values()) {
      const { sourceKey, targetId: id } = row;
      const operation = source.get(sourceKey);
      assertMap(!plan || operation?.entityType === type, "A mapped source key does not identify this entity type in the Portable export.");
      assertMap(row.verification !== "SNAPSHOT_ONLY" || id && snapshot.has(id),
        "A snapshot-only target ID is absent from its entity catalogue.");
      assertMap(row.verification !== "SNAPSHOT_ONLY" || !row.targetName ||
        normalized(row.targetName) === normalized(snapshot.get(id)?.name),
      "A snapshot-only target name disagrees with its catalogue entry.");
      assertMap((row.candidateExistingTargetIds ?? []).every((candidateId) => snapshot.has(candidateId)),
        "A candidate ID is absent from its recorded snapshot catalogue.");
      if (type !== "OPERATOR") {
        const operator = index.get("OPERATOR").get(row.sourceOperatorKey);
        assertMap(operator && (!operation || operatorKeys(operation).includes(row.sourceOperatorKey)) &&
          refersToBinding(row.targetOperatorId, operator),
        "A mapped entity has an inconsistent source or target operator reference.");
      }
      if (type === "RECRUITMENT") {
        const project = index.get("OPERATOR_PROJECT").get(row.sourceProjectKey);
        assertMap(project && (!operation || operation.payload.projectId === row.sourceProjectKey) &&
          refersToBinding(row.targetProjectId, project),
        "A mapped recruitment has an inconsistent project reference.");
      }
    }
  }
  for (const conflict of document.conflicts) {
    const type = [...index].find(([, rows]) => rows.has(conflict.sourceKey))?.[0];
    const snapshot = { OPERATOR: institutions, OPERATOR_PROJECT: projects, RECRUITMENT: rounds }[type];
    assertMap(snapshot && (conflict.targetId === undefined || snapshot.has(conflict.targetId)) &&
      (conflict.candidateExistingTargetIds === undefined || Array.isArray(conflict.candidateExistingTargetIds) &&
        conflict.candidateExistingTargetIds.every((id) => snapshot.has(id))) &&
      (conflict.sourceOperatorId === undefined || institutions.has(conflict.sourceOperatorId)) &&
      (conflict.existingOwnerOperatorId === undefined || institutions.has(conflict.existingOwnerOperatorId)) &&
      (conflict.sourceProjectTargetId === undefined || projects.has(conflict.sourceProjectTargetId)),
    "A map conflict refers to a source or target absent from the recorded snapshot.");
  }
  for (const name of childSections) {
    assertMap(object(childMappings[name]) && Object.values(childMappings[name]).every((row) =>
      object(row) && nullableId(row.targetId) && (row.scope == null || targetId(row.scope)) &&
      (row.sha256 === undefined || digest(row.sha256)) && (row.logicalRef == null || key(row.logicalRef)) &&
      (row.rowFingerprint === undefined || digest(row.rowFingerprint))),
    "The map contains an invalid child mapping.");
  }
  const seed = Object.fromEntries([...index].map(([type, rows]) => {
    const mapped = [...rows.values()].filter((row) => row.targetId).length;
    return [entityGroups[type], { mapped, createIfMissing: rows.size - mapped }];
  }));
  return {
    document, seed, sourceChanged: Boolean(sourceFingerprint &&
      metadata.sourcePortableSha256.toLowerCase() !== sourceFingerprint.toLowerCase()),
    bindings(operation) {
      return sourceKeysFor(operation).map((sourceKey) => index.get(operation.entityType)?.get(sourceKey)).filter(Boolean);
    },
    child(operation) {
      return childMappings[childGroups[operation.entityType]]?.[operation.id];
    },
  };
}

export async function readMapFile(path, context) {
  let document;
  try {
    document = JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new MigrationError("INVALID_MAP_FILE", "Could not read the FundPilot identity map as JSON.");
  }
  return validateMapFile(document, context);
}

function entityRow(operation, sourceKey, target, previous, context) {
  const changed = previous?.targetId && previous.targetId !== target.id;
  const retained = (previous?.previousTargets ?? []).filter(({ targetId }) => targetId !== previous?.targetId);
  return {
    ...previous, sourceKey, sourceName: operation.payload.name ?? operation.payload.workingName,
    ...(operation.entityType !== "OPERATOR" && {
      sourceOperatorKey: previous?.sourceOperatorKey ?? operatorKeys(operation)[0],
      targetOperatorId: target.operatorId,
    }),
    ...(operation.entityType === "RECRUITMENT" && {
      sourceProjectKey: operation.payload.projectId,
      targetProjectId: context.projectId,
      officialNumber: operation.payload.identifiers?.official ?? null,
    }),
    targetId: target.id, targetName: target.name,
    action: "REUSE_AND_ENRICH", verification: "VERIFIED",
    ...(changed && { previousTargets: [...retained, { targetId: previous.targetId,
      targetName: previous.targetName ?? null, verification: previous.verification }] }),
  };
}

export function exportMapFile(mapFile, operations, results) {
  const updated = structuredClone(mapFile.document);
  const groups = new Map(Object.entries(entityGroups).map(([type, group]) =>
    [type, new Map(updated.entities[group].map((row) => [row.sourceKey, row]))]));
  const rows = new Map(results.map((result) => [result.id, result]));
  for (const operation of operations) {
    const result = rows.get(operation.id);
    if (!result?.target || !result.identityVerified) continue;
    const { target } = result;
    const group = groups.get(operation.entityType);
    if (group && targetId(target.id)) {
      for (const sourceKey of sourceKeysFor(operation)) {
        group.set(sourceKey, entityRow(operation, sourceKey, target, group.get(sourceKey), { projectId: target.projectId }));
      }
    }
    const childGroup = childGroups[operation.entityType];
    if (childGroup) {
      const physical = operation.entityType === "PHYSICAL_FILE";
      const id = targetId(target.id) ? target.id : null;
      updated.childMappings[childGroup][operation.id] = {
        targetId: id, scope: target.scope, verification: id ? "VERIFIED" : "LOGICAL_ONLY",
        logicalRef: operation.id,
        ...(physical && result.file?.sha256 && { sha256: result.file.sha256 }),
        ...(target.rowFingerprint && { rowFingerprint: target.rowFingerprint }),
      };
    }
    if (operation.entityType === "FUNDING_VARIANT" && operation.payload.serviceCategoryId) {
      const category = operation.payload.serviceCategoryId;
      const existing = updated.childMappings.serviceCategories[category];
      if (target.serviceId || !existing?.targetId) {
        updated.childMappings.serviceCategories[category] = {
          targetId: target.serviceId ?? null, verification: target.serviceId ? "VERIFIED" : "LOGICAL_ONLY", logicalRef: category,
        };
      }
    }
  }
  for (const [type, group] of groups) updated.entities[entityGroups[type]] = [...group.values()];
  const mapped = Object.fromEntries(Object.entries(updated.entities).map(([name, list]) =>
    [name, list.filter((row) => row.targetId).length]));
  updated.summary = { ...updated.summary, mapped,
    createIfMissing: Object.fromEntries(Object.entries(mapped).map(([name, count]) => [name, updated.entities[name].length - count])) };
  return updated;
}

export function matchesMapName(row, sourceName, liveName, variant) {
  const source = normalized(sourceName);
  const live = normalized(liveName);
  if (!source || !live) return false;
  if (source === live) return true;
  if (!variant || row?.match !== variant || normalized(row.sourceName) !== source || normalized(row.targetName) !== live) return false;
  if (variant !== "SAME_OWNER_NAME_VARIANT") return true;
  // The mapped project titles may have an inflection or spelling difference.
  // A snapshot alias alone cannot identify a substantially different title.
  let at = 0;
  while (source[at] === live[at] && at < source.length) at++;
  return Math.min(source.length, live.length) >= 12 &&
    (source.slice(at + 1) === live.slice(at + 1) ||
      source.slice(at + 1) === live.slice(at) || source.slice(at) === live.slice(at + 1));
}
