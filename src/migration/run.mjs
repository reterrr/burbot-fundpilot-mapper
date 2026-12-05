import { join } from "node:path";
import { aliasesFor, mapOperation, scopedDuplicateKey } from "./mapping.mjs";
import { entityGroups, exportMapFile, targetId } from "./identity-map.mjs";
import { pendingProjectReview, projectMapReview, projectOperatorKey, projectReview, projectWasCreated } from "./project-recovery.mjs";
import { diagnostic, fingerprint, MigrationError, webUrl, writePrivate } from "./support.mjs";

const supported = new Set(["plan", "reconcile", "apply", "resume", "verify"]);
const topLevel = new Set(["OPERATOR", "OPERATOR_PROJECT", "RECRUITMENT"]);
const outcomes = new Set(["FOUND_EXACT", "NOT_FOUND", "AMBIGUOUS", "LOOKUP_FAILED"]);
const unverifiedParents = new Set(["AMBIGUOUS", "BLOCKED", "FAILED", "OFFLINE", "SKIPPED"]);
const now = () => new Date().toISOString();
const issue = (code, message, fields) => ({ code, message, ...(fields?.length && { fields }) });

function semanticInput(operation, fields, artifact) {
  const p = operation.payload;
  const raw = p.sourceFields && Object.fromEntries(Object.entries(p.sourceFields)
    .filter(([key]) => !["id", "objectId", "variant_no", "importKey", "evidence", "source_references"].includes(key)));
  return fingerprint({ fields, raw, originalSource: p.originalSource?.url ?? p.sourcePageUrl,
    operators: p.operatorAssignments?.map((row) => [row.operatorId, row.assignmentType]).sort(),
    contacts: p.contacts?.map((row) => [row.kind, row.value]).sort(),
    fileDigest: artifact?.sha256,
    ...(operation.entityType === "DOCUMENT_REQUIREMENT" && { files: p.sourceFileSourceIds }),
  });
}

function parentContext(operation, attempts, operations) {
  const deps = operation.dependencies.map((id) => {
    const prior = attempts.get(id);
    return {
      ...prior, operation: operations.get(id), id,
      ...(unverifiedParents.has(prior?.status) ||
        prior?.status === "UPDATE_AVAILABLE" && !prior.verifiedParent ? { target: undefined } : {}),
    };
  });
  const ofType = (...types) => deps.find(({ operation }) => types.includes(operation.entityType));
  const round = ofType("RECRUITMENT", "RECRUITMENT_CONDITIONS");
  const project = ofType("OPERATOR_PROJECT");
  const p = operation.payload;
  const operator = operation.entityType === "RECRUITMENT"
    ? deps.find(({ operation }) => operation.entityType === "OPERATOR"
        && operation.payload.sourceObjectId === p.mainOperatorId)
    : ofType("OPERATOR");
  const files = [...deps.filter(({ operation }) => operation.entityType === "PHYSICAL_FILE"),
    ...(p.optionalFileOperationIds ?? []).map((id) => ({ ...attempts.get(id), operation: operations.get(id) }))];
  const evidence = files.find(({ operation, target }) => target?.id &&
    p.sourceFileSourceIds?.includes(operation.sourceRowKey));
  return {
    operator: operator?.target,
    project: project?.target ?? round?.target?.project,
    round: round?.target,
    owner: round?.target ?? project?.target ?? operator?.target,
    parents: deps,
    template: files.find(({ operation }) => operation.sourceRowKey === p.originalFileSourceId)?.target,
    sourceFile: evidence?.target,
    unavailableEvidence: files.some(({ operation, status }) => ["BLOCKED", "FAILED", "AMBIGUOUS", "SKIPPED"].includes(status) &&
      p.sourceFileSourceIds?.includes(operation.sourceRowKey)),
  };
}

function aliases(op, context) {
  const keys = aliasesFor(op);
  if (op.entityType === "OPERATOR_PROJECT" && context.operator?.id) {
    // The operator may have a different source alias in a selected export.
    keys.push(JSON.stringify(["project-scope", op.sourceObjectId, context.operator.id]));
  }
  return keys;
}

export async function migrate({ plan, remote, registry, files, mode, uploadLimit = Infinity, operatorMap = new Map(),
  projectMap = new Map(), mapFile, offline, fundingRatePolicy = "strict", baseUrl, onProgress = () => {} }) {
  if (!supported.has(mode)) throw new MigrationError("INVALID_MODE", "Choose plan, reconcile, apply, resume or verify.");
  const apply = mode === "apply" || mode === "resume";
  const mapMode = Boolean(mapFile);
  const projectKeys = new Set(plan.operations.filter(({ entityType }) => entityType === "OPERATOR_PROJECT")
    .map(({ sourceObjectId }) => sourceObjectId));
  if (projectMap.size && (apply || [...projectMap.keys()].some((key) => !projectKeys.has(key)))) {
    throw new MigrationError("INVALID_PROJECT_MAP", "Use a read-only mode and supply project keys from this migration plan.");
  }
  const operationIndex = new Map(plan.operations.map((operation) => [operation.id, operation]));
  const recoveredKeys = new Set((plan.recoveredDependencies ?? []).map(({ key }) => key));
  const mappings = new Map(plan.operations.map((operation) =>
    [operation.id, mapOperation(operation, operationIndex, { fundingRatePolicy })]));
  const duplicates = new Map();
  for (const operation of plan.operations) {
    if (mapMode && topLevel.has(operation.entityType)) continue;
    const key = scopedDuplicateKey(operation, mappings.get(operation.id).fields);
    if (!key) continue;
    const token = fingerprint(key);
    const group = duplicates.get(token) ?? [];
    group.push(operation.id);
    duplicates.set(token, group);
  }
  for (const group of duplicates.values()) {
    if (group.length > 1) for (const id of group) mappings.get(id).blocking.push(
      issue("SOURCE_IDENTITY_AMBIGUOUS", "Several source rows would use the same target identity in this scope."),
    );
  }
  const artifacts = new Map();
  const preflight = new Map();
  const execution = new Map();
  const fileOperations = offline ? [] : plan.operations.filter(({ entityType }) => entityType === "PHYSICAL_FILE");
  let nextFile = 0;
  await Promise.all(Array.from({ length: Math.min(2, fileOperations.length) }, async () => {
    while (nextFile < fileOperations.length) {
      const index = nextFile++;
      const operation = fileOperations[index];
      const { id, payload, blockingConflicts } = operation;
      const key = operation.sourceRowKey ?? operation.sourceObjectId;
      onProgress({ phase: "file", action: "START", index: index + 1,
        total: fileOperations.length, key });
      const identity = semanticInput(operation, mappings.get(id).fields);
      try {
        const invalid = blockingConflicts.find(({ code }) => ["DUPLICATE_SOURCE_ID", "INVALID_SOURCE_IDENTITY", "MISSING_REFERENCE", "INVALID_FILE_URL"].includes(code));
        if (invalid) throw new MigrationError(invalid.code, invalid.message);
        const previous = registry.get(aliasesFor(operation))?.fileArtifact;
        const cachedDigest = previous?.identity === identity ? previous.sha256 : undefined;
        const asset = await files.prepare(payload, { cachedDigest });
        artifacts.set(id, { identity, asset });
        onProgress({ phase: "file", action: "DONE", index: index + 1, total: fileOperations.length,
          key, status: "READY", via: asset.via });
      } catch (error) {
        const problem = diagnostic(error, "The file could not be downloaded or verified.");
        artifacts.set(id, { identity, problem });
        onProgress({ phase: "file", action: "DONE", index: index + 1, total: fileOperations.length,
          key, status: "UNAVAILABLE", code: problem.code });
      }
    }
  }));
  async function process(operation, attempts, write) {
    const { id, entityType, payload: source } = operation;
    const isProject = entityType === "OPERATOR_PROJECT";
    const isFoundation = topLevel.has(entityType);
    const hints = mapFile?.bindings(operation) ?? [];
    const mapBinding = hints.find(({ targetId }) => targetId) ?? hints[0];
    const projectOverride = isProject ? projectMap.get(operation.sourceObjectId) : undefined;
    const identityOnly = entityType === "OPERATOR" ? source.sourceObjectIds.every((key) => recoveredKeys.has(key)) :
      entityType === "OPERATOR_PROJECT" && recoveredKeys.has(operation.sourceObjectId);
    const { fields, blocking, unsupported, skipped, optional, conversion } = mappings.get(id);
    const context = parentContext(operation, attempts, operationIndex);
    const keys = aliases(operation, context);
    let entry;
    let input;
    let actual;
    const { asset, identity: fileIdentity, problem: fileProblem } = artifacts.get(id) ?? {};
    let wrote = false;
    let request;
    let operatorOverride;
    let confirmedOperatorOverride;
    let confirmedProjectOverride;
    let recruitmentReadiness;
    let replacedMapTarget;
    const runtimeLosses = [];
    const warnings = [];

    function verifiedFile(target) {
      return asset && { verifiedFileDigest: asset.sha256, verifiedFileTargetId: target.id };
    }

    const record = (status, properties = {}) => {
      const next = {
        ...entry,
        sourceKey: operation.sourceObjectId,
        importKey: source.importKey ?? source.originalSource?.importKey ?? operation.sourceObjectId,
        rowKey: operation.sourceRowKey ?? null,
        entityType,
        ...(source.sourceOrigins && { sourceOrigins: source.sourceOrigins.map(({ originalValues, ...origin }) => origin) }),
        ...(source.conditionOrigins && { conditionOrigins: source.conditionOrigins }),
        ...(confirmedOperatorOverride && { operatorOverride: confirmedOperatorOverride }),
        ...(confirmedProjectOverride && { projectConfirmation: confirmedProjectOverride }),
        ...(replacedMapTarget && { supersededMapTarget: replacedMapTarget }),
        inputFingerprint: plan.source.fingerprint,
        latestFingerprint: input ?? entry?.latestFingerprint ?? null,
        status,
        ...(asset && { fileArtifact: { sha256: asset.sha256, identity: fileIdentity } }),
        error: null,
        ...properties,
      };
      if (isProject) {
        if (entry?.pending && !next.projectWrite) {
          next.projectWrite = {
            sourceOperatorKey: projectOperatorKey(operation),
            targetOperatorId: entry.target?.scope ?? context.operator?.id,
            evidence: [],
            ...(entry.error && { problem: entry.error }),
          };
        }
        next.projectVerification = projectReview(operation, context.operator, next, actual);
        if (next.pending && !["CREATE_ATTEMPTED", "TARGET_OBSERVED"].includes(status)) next.status = "PENDING_VERIFICATION";
      }
      entry = registry.save(keys, next);
    };
    const done = (status, { problems = [], target, differences, fileStatus = asset ? "READY" : undefined,
      verifiedParent = false, identityVerified = false } = {}) => {
      const losses = [...unsupported, ...runtimeLosses, ...(actual?.unsupported ?? [])];
      const requiredLoss = ["AMBIGUOUS", "BLOCKED", "FAILED"].includes(status) &&
        !(conversion.rule === "REPRESENTATIVE_RATE_PROPOSAL" &&
          problems.every((problem) => problem.code === "FUNDING_RATE_UNREPRESENTABLE"));
      const mappingCompleteness = requiredLoss ? "BLOCKED" :
        losses.length || skipped || ["REPRESENTATIVE_RATE_PROPOSAL", "MAXIMUM_CONDITIONAL_RATE"].includes(conversion.rule)
          ? "PARTIAL" : "FULL";
      return {
        id, entityType, status, target, verifiedParent, sourceObjectId: operation.sourceObjectId, sourceRowKey: operation.sourceRowKey,
        sourceUrl: source.url ?? source.sourceUrl ?? source.originalSource?.url ?? source.sourceOrigins?.[0]?.url,
        parentUrl: context.owner?.url,
        lookup: actual && { status: actual.status, candidates: actual.candidates },
        ...(isProject && { projectVerification: entry?.projectVerification }),
        ...(recruitmentReadiness && { recruitmentReadiness }),
        ...(mapMode && { identityVerified, warnings,
          ...(mapBinding && { mapBinding: { sourceKey: mapBinding.sourceKey, targetId: mapBinding.targetId,
            action: mapBinding.action, verification: mapBinding.verification } }) }),
        fieldDifferences: differences, problems, unsupported: losses, fileStatus,
        mappingCompleteness, conversion, targetFields: request?.payload ?? fields,
        ...(entityType === "PHYSICAL_FILE" && { file: { name: source.name, originalUrl: source.url,
          ...(asset && { sha256: asset.sha256, bytes: asset.bytes, via: asset.via, cached: Boolean(asset.cached) }) } }), wrote,
      };
    };
    const permittedDetails = context.owner?.owned === true || mapMode && context.owner?.mapVerified === true;
    const projectProblem = (problem, status = "AMBIGUOUS") => {
      record(status, { error: problem });
      return done(status, { problems: [problem] });
    };
    const unverifiedProject = () => {
      const problem = actual.problem ?? (entry?.pending && !entry.target && actual.status === "NOT_FOUND" ?
        issue("WRITE_OUTCOME_UNKNOWN", "The previous project submit has no confirmed match in the catalogue.") :
        issue("PROJECT_IDENTITY_UNCONFIRMED", "The project has no verified FundPilot identity."));
      if (problem.code === "WRITE_OUTCOME_UNKNOWN" && entry?.projectWrite?.problem?.code === "WRITE_REJECTED") {
        return projectProblem(entry.projectWrite.problem);
      }
      if (actual.status === "LOOKUP_FAILED" && entry?.pending) {
        return projectProblem({
          ...issue(entry.target ? "PROJECT_IDENTITY_UNCONFIRMED" : "WRITE_OUTCOME_UNKNOWN",
            "The previous project submit could not be reconciled in FundPilot."),
          cause: problem,
        }, "FAILED");
      }
      return projectProblem(problem, actual.status === "LOOKUP_FAILED" ? "FAILED" : "AMBIGUOUS");
    };
    const sizeBlock = () => {
      const problem = issue("TARGET_UPLOAD_SIZE_LIMIT", "The verified file exceeds the configured FundPilot upload limit of " + uploadLimit + " bytes.");
      record("BLOCKED", { error: problem });
      return done("BLOCKED", { problems: [problem], fileStatus: "UPLOAD_LIMIT" });
    };
    try {
      if (offline) {
        const problems = [...operation.blockingConflicts, ...blocking];
        return done(problems.length ? "BLOCKED" : skipped ? "SKIPPED" : "OFFLINE", { problems });
      }
      entry = registry.get(keys);
      if (entityType === "OPERATOR") {
        const overrides = new Set(source.sourceObjectIds.map((key) => operatorMap.get(key)).filter(Boolean));
        if (overrides.size > 1 || overrides.size && entry?.operatorOverride && !overrides.has(entry.operatorOverride)) {
          const problem = issue("OPERATOR_OVERRIDE_CONFLICT", "The manual operator selections disagree with one another or with the saved mapping.");
          record("AMBIGUOUS", { error: problem });
          return done("AMBIGUOUS", { problems: [problem] });
        }
        operatorOverride = overrides.values().next().value ?? entry?.operatorOverride;
        if (operatorOverride && entry?.target?.id && operatorOverride !== entry.target.id) {
          const problem = issue("OPERATOR_OVERRIDE_CONFLICT", "The manual selection differs from the saved FundPilot target.");
          record("AMBIGUOUS", { error: problem });
          return done("AMBIGUOUS", { problems: [problem], target: entry.target });
        }
      }
      const local = [...operation.blockingConflicts, ...blocking];
      if (mapMode && isFoundation) {
        const manualId = operatorOverride ?? projectOverride?.targetProjectId;
        const suggested = hints.filter(({ targetId }) => targetId && targetId !== entry?.supersededMapTarget);
        const ids = new Set(suggested.map(({ targetId }) => targetId));
        if (ids.size > 1 || entry?.target?.id && suggested.some(({ targetId }) => targetId !== entry.target.id)) {
          local.push(issue("MAP_REGISTRY_CONFLICT", "The map disagrees with a saved target or contains conflicting aliases."));
        }
        if (manualId && mapBinding?.targetId && manualId !== mapBinding.targetId) {
          warnings.push(issue("MAP_OVERRIDE_SELECTED", "An explicit identity override takes precedence over the map hint."));
        }
      }
      if (local.some(({ code }) => code === "RECRUITMENT_PROJECT_SCOPE_MISMATCH")) {
        recruitmentReadiness = "BLOCKED_OWNERSHIP_MISMATCH";
      }
      if (fileProblem) {
        record("BLOCKED", { error: fileProblem });
        return done("BLOCKED", { fileStatus: "UNAVAILABLE", problems: [fileProblem, ...local] });
      }
      if (local.length) {
        if (asset?.bytes > uploadLimit) return sizeBlock();
        record("BLOCKED", { error: local[0] });
        return done("BLOCKED", { problems: local });
      }
      if (skipped) {
        return done("SKIPPED");
      }
      input = semanticInput(operation, fields, asset);
      const missing = context.parents.filter(({ target }) => !target);
      if (missing.length) {
        if (asset?.bytes > uploadLimit) return sizeBlock();
        const deferred = missing.every(({ status }) => status === "NEW" || status === "WAITING");
        const status = deferred && mode !== "verify" ? "WAITING" : "BLOCKED";
        const problem = { ...issue(deferred ? "WAITING_FOR_PARENT" : "BLOCKED_DEPENDENCY",
          "A required target parent must be located or created first."),
          dependencies: missing.map(({ id }) => id) };
        const projectParent = missing.find(({ operation }) => operation.entityType === "OPERATOR_PROJECT");
        if (entityType === "RECRUITMENT" && projectParent) {
          recruitmentReadiness = projectParent.projectVerification?.state === "OWNER_MISMATCH" ?
            "BLOCKED_OWNERSHIP_MISMATCH" : "WAITING_FOR_PROJECT_VERIFICATION";
        }
        record("BLOCKED", { error: problem });
        return done(status, { problems: [problem] });
      }
      if (isProject) {
        const savedOperator = entry?.projectWrite?.targetOperatorId ?? entry?.target?.scope;
        if (projectOverride && (projectOverride.sourceOperatorKey !== projectOperatorKey(operation) ||
            projectOverride.targetOperatorId !== context.operator?.id ||
            entry?.target?.id && projectOverride.targetProjectId !== entry.target.id ||
            savedOperator && projectOverride.targetOperatorId !== savedOperator)) {
          return projectProblem(issue("PROJECT_MAP_CONFLICT",
            "The reviewed project mapping conflicts with the source main operator, resolved operator or saved checkpoint."));
        }
        if (savedOperator && savedOperator !== context.operator?.id) {
          return projectProblem({ ...issue("PROJECT_OWNER_MISMATCH", "The saved project association uses a different operator."),
            savedOperatorId: savedOperator });
        }
      }
      if (entityType === "RECRUITMENT" && context.project?.operatorId !== undefined &&
          context.project.operatorId !== context.operator?.id) {
        recruitmentReadiness = "BLOCKED_OWNERSHIP_MISMATCH";
        const problem = issue("RECRUITMENT_PROJECT_SCOPE_MISMATCH", "The verified FundPilot project belongs to a different operator.");
        record("BLOCKED", { error: problem });
        return done("BLOCKED", { problems: [problem] });
      }
      if (entityType === "GEOGRAPHY" && (!context.round?.operatorId ||
          context.operator && context.round.operatorId !== context.operator.id)) {
        const problem = issue("GEOGRAPHY_SCOPE_MISMATCH", "The target recruitment belongs to a different operator.");
        record("BLOCKED", { error: problem });
        return done("BLOCKED", { problems: [problem] });
      }

      if (context.unavailableEvidence) runtimeLosses.push(issue("DOCUMENT_EVIDENCE_FILE_UNAVAILABLE",
        "Nie można potwierdzić pliku dowodowego. Jego odsyłacz zachowano w źródle."));
      const payload = { ...fields,
        ...(entityType === "RECRUITMENT" && {
          announcementUrl: source.announcementUrl ?? undefined,
          startDate: source.dates.exact.startDate ?? undefined,
          endDate: source.dates.exact.endDate ?? undefined,
        }),
        ...(entityType === "DOCUMENT_REQUIREMENT" && {
          ...(context.template && { originalFile: context.template.id }),
          ...(context.sourceFile && { sourceFile: context.sourceFile.id }),
        }),
      };
      request = { operation, payload, context, asset, optional, runtimeLosses, operatorOverride, projectOverride,
        mapMode, mapBinding, childBinding: mapFile?.child(operation),
        targetClaimed: (target) => registry.targetClaimed(target, entityType, entry),
        verifiedFileIds: asset ? registry.verifiedFileIds?.(asset.sha256) ?? [] : [],
        otherProjectMapped: (target) => registry.targetClaimed(target, "OPERATOR_PROJECT", entry),
      };
      const recover = async () => {
        const result = await remote.lookup(request, entry);
        if (!outcomes.has(result?.status)) throw new MigrationError("INVALID_LOOKUP", "FundPilot returned an unknown discovery result.");
        return result;
      };
      actual = await recover();
      warnings.push(...(actual.warnings ?? []));
      if (mapMode && isFoundation && mapBinding?.targetId && !entry?.target?.id &&
          (actual.warnings?.some(({ code }) => code === "STALE_MAP_TARGET") ||
            actual.target?.id && actual.target.id !== mapBinding.targetId)) replacedMapTarget = mapBinding.targetId;
      const recoveredParent = entityType === "RECRUITMENT" &&
        context.parents.some(({ projectVerification }) => projectVerification?.recovered);

      async function mutate(lookup) {
        const updating = mapMode && lookup.status === "FOUND_EXACT";
        const permitted = isFoundation || permittedDetails;
        if (!permitted || lookup.canWrite === false) {
          const problem = issue(lookup.reason ?? "EXISTING_RECORD_REVIEW",
            permitted ? "The recorded FundPilot UI cannot safely make this change." :
              "This detail can only be added to a draft created by this migration.");
          record("BLOCKED", { error: problem });
          return done("BLOCKED", { problems: [problem], fileStatus: asset ? "READY" : undefined });
        }

        await remote.write(request, {
          lookup, entry,
          before: () => {
            wrote = true;
            record(isProject ? "CREATE_ATTEMPTED" : "NEW", {
              pending: entry?.pending ?? { fingerprint: input, startedAt: now(),
                ...(mapMode && { kind: updating ? "UPDATE" : "CREATE", existingIds: lookup.existingIds }) },
              ...(updating && { target: lookup.target }),
              ...(isProject && { projectWrite: { targetOperatorId: context.operator.id,
                sourceOperatorKey: projectOperatorKey(operation), evidence: [] } }),
            });
          },
          observed: (target, evidence) => {
            if (!isProject) {
              record("NEW", { target });
              return;
            }
            const conflict = entry.target?.id && entry.target.id !== target.id;
            const observations = entry.projectWrite.evidence;
            record("TARGET_OBSERVED", {
              target: entry.target ?? target,
              projectWrite: { ...entry.projectWrite, evidence: evidence ? [...observations, evidence] : observations },
            });
            if (conflict) throw new MigrationError("PROJECT_IDENTITY_UNCONFIRMED", "The write returned different FundPilot project IDs.");
          },
        });
        actual = await recover();
        if (isProject && actual.status !== "FOUND_EXACT") return unverifiedProject();
        const unverifiedDifferences = (actual.differences ?? [])
          .filter((field) => field === "projectId" || !actual.unsupportedUpdate?.includes(field));
        if (actual.status !== "FOUND_EXACT" || unverifiedDifferences.length ||
            updating && actual.target?.id !== lookup.target.id ||
            registry.targetClaimed(actual.target, entityType, entry)) {
          if (isProject) return projectProblem(issue("PROJECT_IDENTITY_UNCONFIRMED",
            "The saved project could not be uniquely matched to this Burbot project."));
          throw new MigrationError("WRITE_UNCONFIRMED", "The draft write could not be verified after reopening FundPilot.");
        }
        if (actual.unsupportedUpdate?.length) {
          runtimeLosses.push(issue("UNSUPPORTED_EXISTING_UPDATE", "The saved editor did not expose these updates after reopening.",
            actual.unsupportedUpdate));
        }
        const observedNewProject = mapMode && lookup.existingIds && !lookup.existingIds.includes(actual.target.id);
        const created = !updating && (!isProject || projectWasCreated(entry, actual.target) || observedNewProject);
        const status = updating ? "UPDATED" : created ? "CREATED" : "EXISTS";
        const target = { ...actual.target, owned: updating ? entry.target?.owned === true :
          created && (isFoundation || context.owner?.owned === true), ...(mapMode && { mapVerified: true }) };
        record(status, { target, pending: null, baselineFingerprint: input,
          ...(created || updating ? { lastAppliedFingerprint: input } : {}),
          lastVerifiedAt: now(), ...verifiedFile(target) });
        return done(status, { target, identityVerified: true, fileStatus: asset ? "UPLOADED_OR_REUSED" : undefined });
      }

      if (actual.status === "FOUND_EXACT") {
        const createdProject = isProject && projectWasCreated(entry, actual.target);
        const target = { ...actual.target,
          owned: entry?.target?.owned === true || (isProject ? createdProject :
            Boolean(entry?.pending && (entry.target?.id === actual.target?.id || actual.recoveredByPending))
            || (!topLevel.has(entityType) && context.owner?.owned === true)),
          ...(mapMode && { mapVerified: true }),
        };
        const replacingFile = mapMode && entityType === "PHYSICAL_FILE" && asset &&
          entry?.verifiedFileDigest && entry.verifiedFileDigest !== asset.sha256;
        const stableChildId = mapMode && !isFoundation && entry?.target?.id?.startsWith("ui:") &&
          targetId(target.id) && entry.target.scope === target.scope;
        if ((entry?.target?.id && (entry.target.id !== target.id || entry.target.scope !== target.scope) &&
            !replacingFile && !stableChildId) ||
            registry.targetClaimed(target, entityType, entry)) {
          const problem = issue("TARGET_ALREADY_CLAIMED", "The target record is mapped to a different source identity.");
          record("AMBIGUOUS", { error: problem });
          return done("AMBIGUOUS", { problems: [problem] });
        }
        if (actual.manualConfirmed) confirmedOperatorOverride = operatorOverride;
        if (actual.projectConfirmedManually) {
          const { sourceProjectKey, sourceOperatorKey, targetProjectId, targetOperatorId } = projectOverride;
          confirmedProjectOverride = { sourceProjectKey, sourceOperatorKey, targetProjectId, targetOperatorId };
        }
        const recoveredProject = isProject && entry?.pending && { projectRecovered: true, pending: null };
        const differences = actual.differences ?? [];
        const changedInput = (!identityOnly && entry?.baselineFingerprint && entry.baselineFingerprint !== input)
          || (entry?.pending && entry.pending.fingerprint !== input);
        if (recoveredParent && actual.canContinue && target.owned && !changedInput) {
          recruitmentReadiness = "READY_AFTER_PARENT_RECOVERY";
        }
        if (mapMode && differences.length) {
          const unsupportedFields = actual.unsupportedUpdate ?? (actual.canUpdate === false ? differences : []);
          const remaining = differences.filter((field) => !unsupportedFields.includes(field));
          if (unsupportedFields.length) runtimeLosses.push(issue("UNSUPPORTED_EXISTING_UPDATE",
            "The saved editor does not support these updates.", unsupportedFields));
          if (write && remaining.length && actual.canUpdate !== false) return await mutate({ ...actual, target });
          if (!remaining.length && !differences.includes("projectId")) {
            record("EXISTS", { target, ...recoveredProject, pending: null, lastVerifiedAt: now(),
              baselineFingerprint: entry?.baselineFingerprint ?? input, ...verifiedFile(target) });
            return done("EXISTS", { target, identityVerified: true, differences });
          }
        }
        if (!mapMode && changedInput || differences.length) {
          // A new draft may need its project link completed after interruption.
          if (write && !changedInput && actual.canContinue && target.owned) return await mutate(actual);
          const problem = issue(changedInput ? "SOURCE_CHANGED" : "TARGET_DIFFERS",
            changedInput ? "Business data changed since this source identity was mapped." :
              "The current FundPilot values differ from the mapped source fields.", differences);
          record("UPDATE_AVAILABLE", { target, ...recoveredProject, lastVerifiedAt: now(), error: problem,
            baselineFingerprint: entry?.baselineFingerprint ?? input });
          const verifiedParent = (topLevel.has(entityType) || entityType === "RECRUITMENT_CONDITIONS") &&
            !differences.includes("projectId") && !actual.canContinue;
          return done("UPDATE_AVAILABLE", { target, differences, problems: [problem], verifiedParent,
            identityVerified: mapMode && !differences.includes("projectId") && isFoundation });
        }
        const pending = entry?.pending?.fingerprint === input;
        const status = mode === "verify" ? "VERIFIED" : recoveredProject ? (createdProject ? "CREATED" : "EXISTS") :
          pending ? (entry.pending.kind === "UPDATE" ? "UPDATED" : "CREATED") : entry?.target ? "UNCHANGED" : "EXISTS";
        record(status, { target, ...recoveredProject, lastVerifiedAt: now(), pending: null,
          baselineFingerprint: identityOnly ? entry?.baselineFingerprint ?? input : input,
          ...(pending && target.owned && { lastAppliedFingerprint: input }), ...verifiedFile(target),
        });
        return done(status, { target, identityVerified: true, fileStatus: asset ? "CONFIRMED" : undefined });
      }
      if (isProject && (actual.status !== "NOT_FOUND" || entry?.pending || entry?.target)) return unverifiedProject();
      if (actual.status === "AMBIGUOUS" || actual.status === "LOOKUP_FAILED") {
        const status = actual.status === "AMBIGUOUS" ? "AMBIGUOUS" : actual.unsupportedSurface ? "BLOCKED" : "FAILED";
        const problem = actual.problem ?? issue(actual.status, "A unique FundPilot identity could not be confirmed.");
        record(status, { error: problem });
        return done(status, { problems: [problem] });
      }

      // Any recorded target or uncertain submit must be reconciled before another write.
      if (entry?.pending || entry?.target && !(mapMode && actual.additive)) {
        const problem = issue("RECORDED_TARGET_MISSING", "The recorded target or prior write is unconfirmed. Review this identity before retrying.");
        record("BLOCKED", { error: problem });
        return done("BLOCKED", { problems: [problem] });
      }
      if (actual.canWrite === false) {
        const problem = actual.problem ?? issue(actual.reason ?? "UNSUPPORTED_TARGET",
          "This FundPilot surface does not support a confirmed write for this operation.");
        record("BLOCKED", { error: problem });
        return done("BLOCKED", { problems: [problem] });
      }
      if (asset?.bytes > uploadLimit) return sizeBlock();
      if (mode === "verify") {
        const problem = issue("TARGET_MISSING", "No matching FundPilot record was found in the complete lookup.");
        record("FAILED", { error: problem });
        return done("FAILED", { problems: [problem] });
      }
      if (recoveredParent) recruitmentReadiness = "READY_AFTER_PARENT_RECOVERY";
      if (write) return await mutate(actual);
      if (!isFoundation && !permittedDetails) {
        const problem = issue("EXISTING_RECORD_REVIEW",
          "The missing detail belongs to an existing record. Review it in FundPilot before changing the draft.");
        record("BLOCKED", { error: problem });
        return done("BLOCKED", { problems: [problem] });
      }
      record("NEW");
      return done("NEW", { fileStatus: asset ? "READY" : undefined });
    } catch (error) {
      let problem = diagnostic(error);
      if (isProject && wrote && problem.code === "OPERATION_FAILED") {
        problem = issue("WRITE_OUTCOME_UNKNOWN", "The project submit stopped before its outcome could be verified.");
      }
      if (isProject && ["FORM_INVALID", "SAVE_UNAVAILABLE"].includes(problem.code)) {
        problem = { ...issue("WRITE_REJECTED", problem.message), cause: problem };
      }
      if (entry || problem.code !== "REGISTRY_AMBIGUOUS") record("FAILED", { error: problem,
        ...(isProject && entry?.projectWrite && wrote && { projectWrite: { ...entry.projectWrite, problem } }) });
      return done(problem.code === "REGISTRY_AMBIGUOUS" ? "AMBIGUOUS" : "FAILED", {
        problems: [problem], fileStatus: asset && wrote ? "UNCONFIRMED" : undefined,
      });
    }
  }

  for (let index = 0; index < plan.operations.length; index++) {
    const operation = plan.operations[index];
    const meta = { phase: "preflight", index: index + 1, total: plan.operations.length,
      entityType: operation.entityType, key: operation.sourceRowKey ?? operation.sourceObjectId };
    onProgress({ ...meta, action: "START" });
    const result = await process(operation, preflight, false);
    preflight.set(operation.id, result);
    onProgress({ ...meta, action: "DONE", status: result.status, targetId: result.target?.id,
      code: result.problems?.[0]?.code });
  }
  const pendingProjects = registry.pendingProjects();
  const writeBlocker = apply && !mapMode && pendingProjects.length ? issue("PROJECT_RECONCILIATION_REQUIRED",
    "Reconcile pending project writes before continuing the migration.") : undefined;
  if (apply && !writeBlocker && !offline) {
    remote.beginWrites?.();
    for (let index = 0; index < plan.operations.length; index++) {
      const operation = plan.operations[index];
      const meta = { phase: "execute", index: index + 1, total: plan.operations.length,
        entityType: operation.entityType, key: operation.sourceRowKey ?? operation.sourceObjectId };
      onProgress({ ...meta, action: "START" });
      const review = preflight.get(operation.id);
      const newlyResolved = review.problems.length > 0 && review.problems.every((problem) =>
        problem.code === "BLOCKED_DEPENDENCY" && problem.dependencies?.length &&
        problem.dependencies.every((id) => {
          const parent = execution.get(id);
          return parent?.target && (parent.status !== "UPDATE_AVAILABLE" || parent.verifiedParent);
        }));
      if (["EXISTS", "UNCHANGED", "CREATED", "UPDATED"].includes(review.status) ||
          ["FAILED", "AMBIGUOUS", "BLOCKED", "SKIPPED"].includes(review.status) && !newlyResolved) {
        execution.set(operation.id, review);
      } else {
        execution.set(operation.id, await process(operation, execution, true));
      }
      const result = execution.get(operation.id);
      onProgress({ ...meta, action: "DONE", status: result.status, targetId: result.target?.id,
        code: result.problems?.[0]?.code });
    }
  }
  const results = [...(execution.size ? execution : preflight).values()];
  const counts = Object.fromEntries(["NEW", "EXISTS", "CREATED", "UPDATED", "UNCHANGED", "UPDATE_AVAILABLE", "OFFLINE",
    "AMBIGUOUS", "BLOCKED", "WAITING", "FAILED", "VERIFIED", "SKIPPED"].map((status) =>
    [status, results.filter((result) => result.status === status).length]));
  const usedServices = new Set(plan.operations.filter(({ entityType }) => entityType === "FUNDING_VARIANT")
    .map(({ payload }) => payload.serviceCategoryId));
  const retainedServices = (plan.serviceCategories ?? []).filter(({ key }) => !usedServices.has(key));
  const fileCounts = { BURBOT_SQLITE: 0, REMOTE_URL: 0, FIREFOX: 0, CACHE: 0, LOCAL_RECOVERY: 0 };
  const mappingCounts = { FULL: 0, PARTIAL: 0, BLOCKED: 0 };
  const projectReconciliation = {
    projects: {}, recruitments: {}, pendingWrites: registry.pendingProjects().map(pendingProjectReview),
  };
  const reviewCounts = { identity: 0, financing: 0, geography: 0, documents: 0 };
  const reviewDetails = { ambiguousOperators: 0, ambiguousProjects: 0, representativeRates: 0,
    maximumConditionalRates: 0, confirmedTerytAreas: 0, unsupportedGeographyScopes: 0 };
  const entities = {};
  const fileIssues = [];
  for (const result of results) {
    mappingCounts[result.mappingCompleteness]++;
    if (result.projectVerification) {
      const { state } = result.projectVerification;
      projectReconciliation.projects[state] = (projectReconciliation.projects[state] ?? 0) + 1;
    }
    if (result.recruitmentReadiness) {
      const state = result.recruitmentReadiness;
      projectReconciliation.recruitments[state] = (projectReconciliation.recruitments[state] ?? 0) + 1;
    }
    if (result.status === "AMBIGUOUS") {
      if (result.entityType === "OPERATOR") reviewDetails.ambiguousOperators++;
      if (result.entityType === "OPERATOR_PROJECT") reviewDetails.ambiguousProjects++;
    }
    if (result.conversion.rule === "REPRESENTATIVE_RATE_PROPOSAL") reviewDetails.representativeRates++;
    if (result.conversion.rule === "MAXIMUM_CONDITIONAL_RATE") reviewDetails.maximumConditionalRates++;
    if (result.entityType === "GEOGRAPHY" && result.target) reviewDetails.confirmedTerytAreas++;
    if (result.conversion.rule === "GEOGRAPHY_SCOPE_RETAINED") reviewDetails.unsupportedGeographyScopes++;
    if (result.problems.some(({ code }) => code !== "BLOCKED_DEPENDENCY" && code !== "WAITING_FOR_PARENT")) {
      if (topLevel.has(result.entityType)) reviewCounts.identity++;
      if (result.entityType === "FUNDING_VARIANT") reviewCounts.financing++;
      if (result.entityType === "GEOGRAPHY") reviewCounts.geography++;
      if (["PHYSICAL_FILE", "DOCUMENT_REQUIREMENT"].includes(result.entityType)) reviewCounts.documents++;
    }
    if (topLevel.has(result.entityType)) {
      const entity = entities[result.entityType] ??= {};
      entity[result.status] = (entity[result.status] ?? 0) + 1;
    }
    if (Object.hasOwn(fileCounts, result.file?.via)) fileCounts[result.file.via]++;
    if (["UNAVAILABLE", "UNCONFIRMED", "UPLOAD_LIMIT"].includes(result.fileStatus)) fileIssues.push(result);
  }
  const mapSummary = mapMode ? {
    seed: mapFile.seed, sourceChanged: mapFile.sourceChanged, ...(offline && { offline }),
    reused: results.filter((row) => entityGroups[row.entityType] && row.identityVerified && row.status !== "CREATED").length,
    updated: counts.UPDATED, created: counts.CREATED, unchanged: counts.UNCHANGED,
    ambiguousButCreated: results.filter((row) => row.status === "CREATED" &&
      row.warnings.some(({ code }) => code === "POSSIBLE_DUPLICATE")).length,
    staleMappings: results.filter((row) => row.warnings.some(({ code }) => code === "STALE_MAP_TARGET")).length,
    verifiedIds: results.filter((row) => row.identityVerified && /^[1-9]\d{0,19}$/u.test(row.target?.id)).length,
    pendingWrites: registry.pendingWriteCount?.() ?? projectReconciliation.pendingWrites.length,
    conflicts: results.filter((row) => row.problems.some(({ code }) =>
      ["MAP_REGISTRY_CONFLICT", "MAP_RECORDED_TARGET_INCOMPATIBLE"].includes(code))).length,
    unsupportedUpdates: results.reduce((sum, row) => sum + row.unsupported.filter(({ code }) =>
      code === "UNSUPPORTED_EXISTING_UPDATE").reduce((n, item) => n + (item.fields?.length ?? 1), 0), 0),
    failures: counts.FAILED,
  } : undefined;
  const needsReview = (row) => row.problems.length || row.unsupported.length || row.warnings?.length;
  const summary = {
    version: 1, mode, fundingRatePolicy, source: plan.source, operations: results.length,
    totalBurbotEntities: plan.provenance?.objects.length ?? null,
    counts, existingFound: results.filter((r) => r.target && r.status !== "CREATED").length,
    verified: results.filter((r) => ["VERIFIED", "CREATED", "UPDATED", "EXISTS", "UNCHANGED"].includes(r.status)).length,
    entities, fileCounts, mappingCounts, reviewCounts, reviewDetails, projectReconciliation, writeBlocker, mapFile: mapSummary,
    fileFailures: fileIssues.length,
    missingReferences: plan.missingReferences.length,
    unsupportedFields: (plan.retainedFields?.length ?? 0) + retainedServices.length
      + results.reduce((sum, r) => sum + r.unsupported.length, 0),
    exportScope: plan.missingReferences.length ? "MISSING_DEPENDENCIES" : "NOT_DECLARED",
  };
  const content = results.filter((row) => row.mappingCompleteness !== "FULL").map((row) => {
    const operation = operationIndex.get(row.id);
    const payload = operation.payload;
    const sourceLinks = [...new Set([row.file?.originalUrl, row.sourceUrl,
      ...(payload.sourceOrigins ?? []).map(({ url }) => url)].map((url) => webUrl(url)?.href).filter(Boolean))];
    const targetLinks = [row.target?.url, ...(row.lookup?.candidates ?? []).map(({ url }) => url), row.parentUrl]
      .map(webUrl).filter((url) => url?.origin === webUrl(baseUrl)?.origin && url?.pathname.startsWith("/dashboard/"))
      .map((url) => url.href);
    const originalValues = payload.sourceOrigins?.[0]?.originalValues ?? (row.entityType === "OPERATOR"
      ? payload.sources.map((source) => ({ objectKey: source.sourceObjectId, values: source.sourceFields,
        contacts: source.contacts, url: source.originalSource.url }))
      : payload.sourceFields ?? payload);
    return { id: row.id, entityType: row.entityType, sourceObjectKey: row.sourceObjectId,
      sourceRowKey: row.sourceRowKey, mappingCompleteness: row.mappingCompleteness, status: row.status,
      originalValues, sourceOrigins: payload.sourceOrigins ?? payload.conditionOrigins,
      ...(payload.operatorAssignments && { sourceOperatorAssignments: payload.operatorAssignments }),
      sourceLinks, targetLinks: [...new Set(targetLinks)], selectedTargetValues: row.targetFields,
      conversion: row.conversion, unsupportedFields: row.unsupported, problems: row.problems, warnings: row.warnings };
  });
  return {
    "summary.json": summary,
    ...(mapMode && { "map-file.updated.json": exportMapFile(mapFile, plan.operations, results),
      "map-reconciliation.json": { summary: mapSummary, entities: results.filter(({ entityType }) => entityGroups[entityType]) } }),
    ...(mode === "reconcile" && { "project-map.review.json": projectMapReview(projectReconciliation.pendingWrites) }),
    "effective-recruitments.json": { version: 1, source: plan.source, recruitments: plan.effectiveRecruitments ?? [] },
    "mapping-losses.json": { version: 1, source: plan.source, operations: content,
      unplaced: plan.inheritanceLosses ?? [], retainedSourceFields: plan.retainedFields ?? [],
      sourceIssues: [...plan.blockingIssues, ...(plan.sourceWarnings ?? [])], retainedServices },
    "plan.json": { ...plan, operations: plan.operations.map((operation) => ({
      ...operation, targetFields: mappings.get(operation.id).fields, reconciliation: preflight.get(operation.id),
    })) },
    "conflicts.json": { source: plan.blockingIssues, unmapped: plan.retainedFields, retainedServices,
      entities: results.filter(needsReview) },
    "reconciliation.json": [...preflight.values()],
    "execution.json": [...execution.values()],
    "verification.json": results.map((r) => ({
      id: r.id, status: r.status, mappingCompleteness: r.mappingCompleteness, target: r.target, differences: r.fieldDifferences ?? [],
      problems: r.problems, unsupported: r.unsupported, file: r.file, warnings: r.warnings,
      identityVerified: r.identityVerified, mapBinding: r.mapBinding,
      projectVerification: r.projectVerification, recruitmentReadiness: r.recruitmentReadiness,
    })),
    "issues.json": { version: 1, source: plan.source, unavailableFiles: fileIssues,
      sourceIssues: [...plan.blockingIssues, ...(plan.sourceWarnings ?? [])],
      operations: results.filter(needsReview),
      unmapped: plan.retainedFields ?? [], retainedServices },
  };
}

export async function writeReports(directory, reports) {
  for (const [name, data] of Object.entries(reports)) {
    await writePrivate(join(directory, name), JSON.stringify(data, null, 2) + "\n");
  }
}
