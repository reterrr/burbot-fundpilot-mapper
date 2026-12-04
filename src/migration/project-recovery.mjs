import { readFile } from "node:fs/promises";
import { MigrationError } from "./support.mjs";

const positiveId = (id) => typeof id === "string" && /^[1-9]\d{0,19}$/u.test(id);
const sourceKey = (key) => typeof key === "string" && key.trim() === key && key.length > 0;

export async function readProjectMap(path) {
  if (path === undefined) return new Map();
  try {
    const rows = JSON.parse(await readFile(path, "utf8"));
    if (Array.isArray(rows) && rows.every((row) => row?.confirmed === true &&
        sourceKey(row.sourceProjectKey) && sourceKey(row.sourceOperatorKey) &&
        positiveId(row.targetProjectId) && positiveId(row.targetOperatorId))) {
      const bySource = new Map(rows.map((row) => [row.sourceProjectKey, row]));
      if (bySource.size === rows.length && new Set(rows.map(({ targetProjectId }) => targetProjectId)).size === rows.length) {
        return bySource;
      }
    }
  } catch {
    // Keep source identities and file paths out of configuration errors.
  }
  throw new MigrationError("INVALID_PROJECT_MAP", "Provide a JSON array with unique source project keys and target project IDs, " +
    "source operator keys, positive FundPilot ID strings, and confirmed set to true in each entry.");
}

export function projectOperatorKey(operation) {
  const project = operation.payload;
  return project.scopedOperatorAssignments.find(({ assignmentType }) => assignmentType === "GLOWNY")?.operatorId ??
    project.scopedOperatorId;
}

export function projectWasCreated(entry, target) {
  return Boolean(entry?.projectWrite?.evidence?.some(({ projectId, created }) => projectId === target?.id && created));
}

const verified = new Set(["EXISTS", "UNCHANGED", "CREATED", "VERIFIED", "UPDATE_AVAILABLE"]);
const checkpointStates = new Set(["CREATE_ATTEMPTED", "TARGET_OBSERVED"]);
const reviews = {
  PROJECT_OWNER_UNCONFIRMED: ["EXISTING_OWNER_UNCONFIRMED", "Verify project ownership and record the confirmed association."],
  PROJECT_OWNER_MISMATCH: ["OWNER_MISMATCH", "Check the main operator and the saved FundPilot ownership evidence."],
  PROJECT_MAP_CONFLICT: ["IDENTITY_UNCONFIRMED", "Correct the reviewed mapping after checking the project and operator IDs."],
  PROJECT_IDENTITY_UNCONFIRMED: ["IDENTITY_UNCONFIRMED", "Identify the saved project using its source details and FundPilot record."],
  TARGET_ALREADY_CLAIMED: ["IDENTITY_UNCONFIRMED", "Review the existing registry association for this FundPilot project ID."],
  WRITE_OUTCOME_UNKNOWN: ["WRITE_OUTCOME_UNKNOWN", "Check the FundPilot catalogue or ask a FundPilot administrator to find the submission."],
  WRITE_REJECTED: ["WRITE_REJECTED", "Review the FundPilot rejection and check for a saved record."],
};

export function projectReview(operation, operator, entry, lookup) {
  const isVerified = verified.has(entry.status) && lookup?.status === "FOUND_EXACT";
  const originalIssue = entry.error?.code;
  const reason = reviews[originalIssue] ? originalIssue : entry.pending ? "WRITE_OUTCOME_UNKNOWN" : originalIssue;
  const [state, requiredAction] = isVerified ? [entry.status === "CREATED" ? "CREATED_VERIFIED" : "EXISTING_VERIFIED"] :
    reviews[reason] ?? [lookup?.status === "NOT_FOUND" && !entry.target ? "MISSING" : "LOOKUP_UNCONFIRMED"];
  const candidates = lookup?.candidates ?? [];
  const candidate = candidates.find(({ id }) => id === entry.target?.id) ?? (candidates.length === 1 ? candidates[0] : null);
  const previous = entry.projectVerification;
  const history = new Map([...(previous?.previousCandidates ?? []), ...(previous?.candidates ?? [])]
    .map((item) => [item.id, item]));
  for (const { id } of candidates) history.delete(id);
  return {
    state, checkpoint: isVerified ? "VERIFIED" : checkpointStates.has(entry.status) ? entry.status :
      entry.pending ? "PENDING_VERIFICATION" : undefined,
    sourceProjectKey: operation.sourceObjectId, sourceProjectName: operation.payload.name,
    sourceProjectCode: operation.payload.code, sourceOperatorKey: projectOperatorKey(operation),
    expectedOperator: operator ? { id: operator.id, name: operator.name, url: operator.url } : undefined,
    targetOperatorId: operator?.id ?? entry.projectWrite?.targetOperatorId ?? entry.target?.scope,
    targetProjectId: entry.target?.id ?? candidate?.id,
    targetProjectUrl: entry.target?.url ?? candidate?.url,
    writeAttempted: Boolean(entry.pending || entry.projectWrite),
    recovered: Boolean(entry.projectRecovered),
    projectExists: isVerified ? true : candidate?.exists ?? (state === "MISSING" ? false : null),
    identityMatches: isVerified ? true : candidate?.identityMatches ?? null,
    ownershipConfirmed: isVerified,
    candidates,
    ...(history.size && { previousCandidates: [...history.values()] }),
    ...(entry.projectWrite && { writeEvidence: entry.projectWrite.evidence, writeProblem: entry.projectWrite.problem }),
    ...(entry.projectConfirmation && { confirmedMapping: entry.projectConfirmation }),
    ...(!isVerified && { reason, requiredAction }),
  };
}

export function pendingProjectReview(entry) {
  return entry.projectVerification ?? {
    state: "WRITE_OUTCOME_UNKNOWN", checkpoint: "PENDING_VERIFICATION",
    sourceProjectKey: entry.sourceKey, targetProjectId: entry.target?.id, targetProjectUrl: entry.target?.url,
    targetOperatorId: entry.target?.scope, writeAttempted: true, reason: "WRITE_OUTCOME_UNKNOWN",
    projectExists: null, ownershipConfirmed: false, writeProblem: entry.error,
    requiredAction: "Run reconciliation with an export containing this project and its main operator.",
  };
}

export function projectMapReview(pendingWrites) {
  return pendingWrites.map((entry) => {
    const candidates = (entry.candidates ?? []).filter(({ exists, identityMatches }) => exists && identityMatches);
    const eligible = candidates.filter(({ id, ownership, claimed }) => ownership === "UNKNOWN" && !claimed &&
      (!entry.targetProjectId || entry.targetProjectId === id));
    const projectId = eligible.length === 1 && positiveId(eligible[0].id) ? eligible[0].id : null;
    return {
      sourceProjectKey: entry.sourceProjectKey,
      sourceOperatorKey: entry.sourceOperatorKey ?? null,
      targetProjectId: projectId,
      targetOperatorId: positiveId(entry.targetOperatorId) ? entry.targetOperatorId : null,
      confirmed: false,
      reason: entry.reason ?? entry.state,
      candidates: candidates.map(({ id, url, ownership, ownerIds, claimed }) => ({ id, url, ownership, ownerIds, claimed })),
    };
  });
}
