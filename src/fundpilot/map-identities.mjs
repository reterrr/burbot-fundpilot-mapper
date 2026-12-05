import { matchesMapName } from "../migration/identity-map.mjs";
import { comparableUrl, MigrationError, normalized } from "../migration/support.mjs";
import { valuesDiffer } from "../migration/mapping.mjs";
import { failed, found, missing, operatorSignals, safeLookup } from "./identities.mjs";
import { PATH, numericId, projectTarget } from "./page.mjs";

const same = (left, right) => Boolean(left && right && normalized(left) === normalized(right));
const issue = (code, message, fields) => ({ code, message, ...(fields && { fields }) });

function projectRecord(observed, request, entry, pointer) {
  const { option, evidence } = observed;
  if (!option) return null;
  const operatorId = request.context.operator.id;
  const reviewed = request.projectOverride ?? entry?.projectConfirmation;
  const ownerIds = [...new Set([numericId(option.operatorId), numericId(option.groupOperatorId),
    ...evidence.map((item) => numericId(item.operatorId)),
    ...(entry?.projectWrite?.evidence ?? []).filter(({ projectId }) => projectId === pointer.id)
      .map((item) => numericId(item.operatorId)),
    reviewed?.targetProjectId === pointer.id ? numericId(reviewed.targetOperatorId) : null,
  ].filter(Boolean))];
  return { ...pointer, name: option.label, code: option.code, ownerIds, evidence,
    operatorId: ownerIds[0], scope: operatorId };
}

function sameSchedule(payload, fields) {
  const sourceUrl = comparableUrl(payload.announcementUrl);
  return Boolean(sourceUrl && sourceUrl === comparableUrl(fields.announcementUrl) ||
    payload.startDate && payload.startDate === fields.startDate &&
    (!payload.endDate || payload.endDate === fields.endDate));
}

function updateOptions(differences, storedFields, editable) {
  const unsupportedUpdate = differences.filter((field) => !editable || !storedFields.includes(field));
  return { canUpdate: editable, unsupportedUpdate };
}

function evaluate(type, record, request, entry, preferredId) {
  const { payload, mapBinding: hint, context, operation } = request;
  const targetId = record.id;
  const known = entry?.target?.id === targetId;
  const preferred = targetId === preferredId;
  const sameName = same(payload.name, record.name);
  const savedName = known && same(entry.target.name, record.name);
  const preexisting = entry?.pending?.existingIds?.includes(targetId) && !known;
  if (preexisting) return { similar: sameName };
  if (type === "OPERATOR") {
    const matchesIdentifier = operatorSignals(payload, record.fields).some(([source, target]) => source === target);
    const identity = sameName && (preferred || matchesIdentifier) || known && (savedName || matchesIdentifier);
    const differences = valuesDiffer(payload, record.fields);
    return { similar: sameName || matchesIdentifier, match: identity && found(record, differences,
      { ...updateOptions(differences, Object.keys(record.fields), record.editable),
        manualConfirmed: request.operatorOverride === targetId }) };
  }
  const operatorId = context.operator.id;
  const ownerIds = record.ownerIds;
  const ownerConfirmed = ownerIds.length === 1 && ownerIds[0] === operatorId;
  if (type === "OPERATOR_PROJECT") {
    const sameCode = same(operation.payload.code, record.code);
    const conflictingCode = operation.payload.code && record.code && !sameCode;
    const variant = preferred && matchesMapName(hint, payload.name, record.name, "SAME_OWNER_NAME_VARIANT");
    const identity = (sameName || sameCode || savedName || variant) && !conflictingCode;
    return { similar: sameName || sameCode,
      rejected: !ownerConfirmed ? (ownerIds.length ? "PROJECT_OWNER_MISMATCH" : "PROJECT_OWNER_UNCONFIRMED") :
        !identity ? "PROJECT_IDENTITY_UNCONFIRMED" : undefined,
      match: identity && ownerConfirmed && found(record, sameName ? [] : ["name"],
        { canUpdate: false, projectConfirmedManually: request.projectOverride?.targetProjectId === targetId }) };
  }
  const { official, name } = payload;
  const sameNumber = same(official, record.fields.official);
  const wrongNumber = official && record.fields.official && !sameNumber;
  const variant = preferred && matchesMapName(hint, name, record.name, "SAME_OWNER_PROJECT_DATES_NAME_VARIANT") &&
    Boolean(payload.endDate || comparableUrl(payload.announcementUrl)) && sameSchedule(payload, record.fields);
  const identity = !wrongNumber && (sameNumber || sameName && (preferred || sameSchedule(payload, record.fields)) ||
    savedName || variant);
  const sameProject = record.projectId === context.project.id;
  const unlinked = !record.projectId && (preferred || Boolean(entry?.pending));
  if (!identity || !ownerConfirmed || !(sameProject || unlinked)) return { similar: sameName || sameNumber,
    rejected: !ownerConfirmed ? "RECRUITMENT_OWNER_UNCONFIRMED_OR_MISMATCH" : wrongNumber ? "OFFICIAL_NUMBER_MISMATCH" :
      !identity ? "RECRUITMENT_IDENTITY_UNCONFIRMED" : "RECRUITMENT_PROJECT_SCOPE_MISMATCH" };
  const differences = valuesDiffer({ name, ...(official && { official }) }, record.fields);
  if (unlinked) differences.push("projectId");
  return { similar: true, match: found({ ...record, project: context.project }, differences, {
    ...updateOptions(differences, record.storedFields.map((field) => field === "programId" ? "projectId" : field), record.draft),
    canContinue: unlinked && record.draft,
    recoveredByPending: Boolean(entry?.pending && !entry.target?.id),
  }) };
}

// Each hint is positional information for a read. Type, identity, scope and
// ownership are established by the current record before it can be reused.
export async function findMappedIdentity(request, entry, { origin, list, read }) {
  return safeLookup(async () => {
    const { operation: { entityType: type }, mapBinding: hint, operatorOverride, projectOverride, context } = request;
    const operatorRequired = type !== "OPERATOR";
    if (operatorRequired && (!numericId(context.operator?.id) ||
        type === "RECRUITMENT" && !numericId(context.project?.id))) {
      return failed("MAP_SCOPE_UNVERIFIED", "Resolve the current FundPilot parent identities first.");
    }
    const manualId = operatorOverride ?? projectOverride?.targetProjectId;
    const recordedId = entry?.target?.id;
    const preferredId = recordedId ?? manualId ?? hint?.targetId;
    const path = type === "OPERATOR" ? PATH.editOperator : PATH.conditions;
    const pointerFor = (id) => type === "OPERATOR_PROJECT" ? projectTarget(origin, id) :
      { id, url: new URL(path(id), origin).href };
    const inspect = async (pointer) => {
      const observed = await read(pointer);
      if (!observed) return { similar: false };
      const record = type === "OPERATOR_PROJECT" ? projectRecord(observed, request, entry, pointer) : { ...observed };
      if (!record) return { similar: false };
      if (type === "RECRUITMENT") {
        record.name ||= pointer.name;
        record.fields = { ...record.fields, name: record.name };
        record.ownerIds = [...new Set([...record.ownerIds, numericId(pointer.operatorId)].filter(Boolean))];
        record.operatorId = record.ownerIds[0] ?? record.operatorId;
        record.scope = record.operatorId ?? "";
      }
      return evaluate(type, record, request, entry, preferredId);
    };
    const claimed = (match) => request.targetClaimed?.(match.target);
    let rejected;
    if (preferredId && !entry?.pending?.existingIds?.includes(preferredId)) {
      if (entry?.projectWrite?.evidence?.some(({ projectId }) => recordedId && projectId !== recordedId)) {
        return failed("MAP_RECORDED_TARGET_INCOMPATIBLE", "FundPilot returned conflicting saved project IDs for a previous write.");
      }
      const direct = await inspect(pointerFor(preferredId)).catch((error) => {
        // A missing form can also indicate an unversioned record that needs
        // the catalogue's editor action. Verify from the complete list.
        if (error instanceof MigrationError && ["TARGET_NOT_FOUND", "ROUND_EDITOR_ID_MISMATCH"].includes(error.code) ||
            error?.name === "TimeoutError") return { rejected: error.code ?? "EDITOR_UNAVAILABLE" };
        throw error;
      });
      if (direct.match && !claimed(direct.match)) return direct.match;
      rejected = direct.match ? "TARGET_ALREADY_CLAIMED" : direct.rejected;
    }
    const pointers = (await list()).map((pointer) => type === "OPERATOR_PROJECT"
      ? { ...pointerFor(pointer.value), option: pointer } : pointer);
    const warnings = [];
    if (hint?.targetId && preferredId === hint.targetId && !recordedId && !manualId) {
      warnings.push({ ...issue("STALE_MAP_TARGET", "The map's target could not be verified and a complete lookup was used."),
        targetId: hint.targetId, reason: rejected ?? "IDENTITY_UNCONFIRMED" });
    }
    const candidates = [];
    const exact = [];
    for (const pointer of pointers) {
      const preferred = pointer.id === preferredId;
      if ((recordedId || manualId) && !preferred) continue;
      const name = pointer.option?.label ?? pointer.name;
      const similar = same(request.payload.name, name);
      const knownOwner = pointer.option?.operatorId ?? pointer.operatorId;
      const sameCode = same(request.operation.payload.code, pointer.option?.code);
      if (!preferred && (type === "OPERATOR_PROJECT" && !similar && !sameCode ||
          operatorRequired && knownOwner && knownOwner !== context.operator.id)) {
        if (similar || hint?.candidateExistingTargetIds?.includes(pointer.id)) candidates.push(pointer);
        continue;
      }
      const result = await inspect(pointer);
      if (result.similar || preferred || similar || hint?.candidateExistingTargetIds?.includes(pointer.id)) candidates.push(pointer);
      if (result.match && !claimed(result.match)) exact.push(result.match);
    }
    if (exact.length === 1) return { ...exact[0], warnings: exact[0].target.id === hint?.targetId ? [] : warnings };
    if (recordedId || manualId || entry?.pending) {
      return { status: "AMBIGUOUS", candidates, warnings, problem: issue(
        entry?.pending && !recordedId ? "WRITE_OUTCOME_UNKNOWN" : "MAP_RECORDED_TARGET_INCOMPATIBLE",
        "A saved binding or previous write could not be verified. Reconcile this source identity before retrying.") };
    }
    if (candidates.length || warnings.length) warnings.push(issue("POSSIBLE_DUPLICATE",
      "A complete lookup found possible lookalikes without a safe identity. A separate correctly owned record may be created."));
    return missing({ candidates, warnings, existingIds: pointers.map(({ id }) => id) });
  });
}
