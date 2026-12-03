import { join } from "node:path";
import { aliasesFor, mapOperation, scopedDuplicateKey } from "./mapping.mjs";
import { diagnostic, fingerprint, MigrationError, writePrivate } from "./support.mjs";

const supported = new Set(["plan", "apply", "resume", "verify"]);
const topLevel = new Set(["OPERATOR", "OPERATOR_PROJECT", "RECRUITMENT"]);
const outcomes = new Set(["FOUND_EXACT", "NOT_FOUND", "AMBIGUOUS", "LOOKUP_FAILED"]);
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
  const deps = operation.dependencies.map((id) => ({
    ...attempts.get(id), operation: operations.get(id), id,
    ...(attempts.get(id)?.status === "UPDATE_AVAILABLE" && { target: undefined }),
  }));
  const ofType = (...types) => deps.find(({ operation }) => types.includes(operation.entityType));
  const round = ofType("RECRUITMENT", "RECRUITMENT_CONDITIONS");
  const project = ofType("OPERATOR_PROJECT");
  const p = operation.payload;
  const operator = operation.entityType === "RECRUITMENT"
    ? deps.find(({ operation }) => operation.entityType === "OPERATOR"
        && operation.payload.sourceObjectId === p.mainOperatorId)
    : ofType("OPERATOR");
  const files = deps.filter(({ operation }) => operation.entityType === "PHYSICAL_FILE");
  return {
    operator: operator?.target,
    project: project?.target ?? round?.target?.project,
    round: round?.target,
    owner: round?.target ?? project?.target ?? operator?.target,
    parents: deps,
    template: files.find(({ operation }) => operation.sourceRowKey === p.originalFileSourceId)?.target,
    sourceFile: files.find(({ operation }) => operation.sourceRowKey === p.sourceFileSourceIds?.[0])?.target,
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

export async function migrate({ plan, remote, registry, files, mode, uploadLimit = Infinity }) {
  if (!supported.has(mode)) throw new MigrationError("INVALID_MODE", "Choose plan, apply, resume or verify.");
  const operationIndex = new Map(plan.operations.map((operation) => [operation.id, operation]));
  const recoveredKeys = new Set((plan.recoveredDependencies ?? []).map(({ key }) => key));
  const mappings = new Map(plan.operations.map((operation) => [operation.id, mapOperation(operation, operationIndex)]));
  const duplicates = new Map();
  for (const operation of plan.operations) {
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
  const fileOperations = plan.operations.filter(({ entityType }) => entityType === "PHYSICAL_FILE");
  let nextFile = 0;
  await Promise.all(Array.from({ length: Math.min(2, fileOperations.length) }, async () => {
    while (nextFile < fileOperations.length) {
      const operation = fileOperations[nextFile++];
      const { id, payload, blockingConflicts } = operation;
      const identity = semanticInput(operation, mappings.get(id).fields);
      try {
        const invalid = blockingConflicts.find(({ code }) => ["DUPLICATE_SOURCE_ID", "INVALID_SOURCE_IDENTITY", "MISSING_REFERENCE", "INVALID_FILE_URL"].includes(code));
        if (invalid) throw new MigrationError(invalid.code, invalid.message);
        const previous = registry.get(aliasesFor(operation))?.fileArtifact;
        const cachedDigest = previous?.identity === identity ? previous.sha256 : undefined;
        artifacts.set(id, { identity, asset: await files.prepare(payload, { cachedDigest }) });
      } catch (error) {
        artifacts.set(id, { identity, problem: diagnostic(error, "The file could not be downloaded or verified.") });
      }
    }
  }));
  const requiredFiles = new Map();
  for (const operation of plan.operations) {
    if (operation.entityType !== "DOCUMENT_REQUIREMENT" || operation.payload.fulfillmentMode !== "OPERATOR_TEMPLATE") continue;
    const original = operation.dependencies.find((id) => operationIndex.get(id)?.entityType === "PHYSICAL_FILE" &&
      operationIndex.get(id).sourceRowKey === operation.payload.originalFileSourceId);
    const prepared = artifacts.get(original);
    const blocker = !original ? operation.id : prepared?.problem || prepared?.asset?.bytes > uploadLimit ||
      mappings.get(original).blocking.length ? original : null;
    if (blocker) {
      const dependencies = requiredFiles.get(operation.sourceObjectId) ?? new Set();
      dependencies.add(blocker);
      requiredFiles.set(operation.sourceObjectId, dependencies);
    }
  }

  async function process(operation, attempts, write) {
    const { id, entityType, payload: source } = operation;
    const identityOnly = entityType === "OPERATOR" ? source.sourceObjectIds.every((key) => recoveredKeys.has(key)) :
      entityType === "OPERATOR_PROJECT" && recoveredKeys.has(operation.sourceObjectId);
    const { fields, blocking, unsupported } = mappings.get(id);
    const context = parentContext(operation, attempts, operationIndex);
    const keys = aliases(operation, context);
    let entry;
    let input;
    let actual;
    const { asset, identity: fileIdentity, problem: fileProblem } = artifacts.get(id) ?? {};
    let wrote = false;

    const record = (status, properties = {}) => {
      entry = registry.save(keys, {
        ...entry,
        sourceKey: operation.sourceObjectId,
        importKey: source.importKey ?? source.originalSource?.importKey ?? operation.sourceObjectId,
        rowKey: operation.sourceRowKey ?? null,
        entityType,
        inputFingerprint: plan.source.fingerprint,
        latestFingerprint: input ?? entry?.latestFingerprint ?? null,
        status,
        ...(asset && { fileArtifact: { sha256: asset.sha256, identity: fileIdentity } }),
        error: null,
        ...properties,
      });
    };
    const done = (status, { problems = [], target, differences, fileStatus = asset ? "READY" : undefined } = {}) => ({
      id, entityType, status, target, sourceObjectId: operation.sourceObjectId, sourceRowKey: operation.sourceRowKey,
      lookup: actual && { status: actual.status, candidates: actual.candidates },
      fieldDifferences: differences, problems, unsupported: [...unsupported, ...(actual?.unsupported ?? [])], fileStatus,
      ...(entityType === "PHYSICAL_FILE" && { file: { name: source.name, originalUrl: source.url,
        ...(asset && { sha256: asset.sha256, bytes: asset.bytes, via: asset.via, cached: Boolean(asset.cached) }) } }), wrote,
    });
    const required = requiredFiles.get(operation.sourceObjectId);
    const documentBlock = () => {
      const problem = { ...issue("BLOCKED_DEPENDENCY", "A required operator template must be available before this draft can be written."),
        dependencies: [...required] };
      record("BLOCKED", { error: problem });
      return done("BLOCKED", { problems: [problem] });
    };
    const sizeBlock = () => {
      const problem = issue("TARGET_UPLOAD_SIZE_LIMIT", "The verified file exceeds the configured FundPilot upload limit of " + uploadLimit + " bytes.");
      record("BLOCKED", { error: problem });
      return done("BLOCKED", { problems: [problem], fileStatus: "UPLOAD_LIMIT" });
    };
    try {
      entry = registry.get(keys);
      const local = [...operation.blockingConflicts, ...blocking];
      if (fileProblem) {
        record("BLOCKED", { error: fileProblem });
        return done("BLOCKED", { fileStatus: "UNAVAILABLE", problems: [fileProblem, ...local] });
      }
      if (local.length) {
        record("BLOCKED", { error: local[0] });
        return done("BLOCKED", { problems: local });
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
        record("BLOCKED", { error: problem });
        return done(status, { problems: [problem] });
      }
      if (entityType === "GEOGRAPHY" && context.round?.operatorId !== context.operator?.id) {
        const problem = issue("GEOGRAPHY_SCOPE_MISMATCH", "The target recruitment belongs to a different operator.");
        record("BLOCKED", { error: problem });
        return done("BLOCKED", { problems: [problem] });
      }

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
      const request = { operation, payload, context, asset };
      const recover = () => remote.lookup(request, entry);
      actual = await recover();
      if (!outcomes.has(actual?.status)) throw new MigrationError("INVALID_LOOKUP", "FundPilot returned an unknown discovery result.");

      async function mutate(lookup) {
        if (required?.size) return documentBlock();
        const isFoundation = topLevel.has(entityType);
        const permitted = isFoundation || context.owner?.owned === true;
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
            record("NEW", { pending: { fingerprint: input, startedAt: now() } });
          },
          observed: (target) => record("NEW", { target, pending: entry.pending }),
        });
        actual = await recover();
        if (actual.status !== "FOUND_EXACT" || actual.differences?.length ||
            registry.targetClaimed(actual.target, entityType, entry)) {
          throw new MigrationError("WRITE_UNCONFIRMED", "The draft write could not be verified after reopening FundPilot.");
        }
        const target = { ...actual.target, owned: isFoundation || context.owner?.owned === true };
        record("CREATED", { target, pending: null, baselineFingerprint: input, lastAppliedFingerprint: input,
          lastVerifiedAt: now() });
        return done("CREATED", { target, fileStatus: asset ? "UPLOADED_OR_REUSED" : undefined });
      }

      if (actual.status === "FOUND_EXACT") {
        const target = { ...actual.target,
          owned: entry?.target?.owned === true ||
            Boolean(entry?.pending && (entry.target?.id === actual.target?.id || actual.recoveredByPending))
            || (!topLevel.has(entityType) && context.owner?.owned === true),
        };
        if ((entry?.target?.id && (entry.target.id !== target.id || entry.target.scope !== target.scope)) ||
            registry.targetClaimed(target, entityType, entry)) {
          const problem = issue("TARGET_ALREADY_CLAIMED", "The target record is mapped to a different source identity.");
          record("AMBIGUOUS", { error: problem });
          return done("AMBIGUOUS", { problems: [problem] });
        }
        const differences = actual.differences ?? [];
        const changedInput = (!identityOnly && entry?.baselineFingerprint && entry.baselineFingerprint !== input)
          || (entry?.pending && entry.pending.fingerprint !== input);
        if (changedInput || differences.length) {
          // A new draft may need its project link completed after interruption.
          if (write && !changedInput && actual.canContinue && target.owned) return await mutate(actual);
          const problem = issue(changedInput ? "SOURCE_CHANGED" : "TARGET_DIFFERS",
            changedInput ? "Business data changed since this source identity was mapped." :
              "The current FundPilot values differ from the mapped source fields.", differences);
          record("UPDATE_AVAILABLE", { target, lastVerifiedAt: now(), error: problem,
            baselineFingerprint: entry?.baselineFingerprint ?? input });
          return done("UPDATE_AVAILABLE", { target, differences, problems: [problem] });
        }
        const pending = entry?.pending?.fingerprint === input;
        const status = mode === "verify" ? "VERIFIED" : pending ? "CREATED" : entry?.target ? "UNCHANGED" : "EXISTS";
        record(status, { target, lastVerifiedAt: now(), pending: null,
          baselineFingerprint: identityOnly ? entry?.baselineFingerprint ?? input : input,
          ...(pending && target.owned && { lastAppliedFingerprint: input }),
        });
        return done(status, { target, fileStatus: asset ? "CONFIRMED" : undefined });
      }
      if (actual.status === "AMBIGUOUS" || actual.status === "LOOKUP_FAILED") {
        const status = actual.status === "AMBIGUOUS" ? "AMBIGUOUS" : actual.unsupportedSurface ? "BLOCKED" : "FAILED";
        const problem = actual.problem ?? issue(actual.status, "A unique FundPilot identity could not be confirmed.");
        record(status, { error: problem });
        return done(status, { problems: [problem] });
      }

      // Any recorded target or uncertain submit must be reconciled before another write.
      if (entry?.target || entry?.pending) {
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
      if (required?.size && (entityType === "RECRUITMENT" || entityType === "OPERATOR_PROJECT")) return documentBlock();
      if (mode === "verify") {
        const problem = issue("TARGET_MISSING", "No matching FundPilot record was found in the complete lookup.");
        record("FAILED", { error: problem });
        return done("FAILED", { problems: [problem] });
      }
      if (write) return await mutate(actual);
      if (!topLevel.has(entityType) && context.owner?.owned !== true) {
        const problem = issue("EXISTING_RECORD_REVIEW",
          "The missing detail belongs to an existing record. Review it in FundPilot before changing the draft.");
        record("BLOCKED", { error: problem });
        return done("BLOCKED", { problems: [problem] });
      }
      record("NEW");
      return done("NEW", { fileStatus: asset ? "READY" : undefined });
    } catch (error) {
      const problem = diagnostic(error);
      if (entry || problem.code !== "REGISTRY_AMBIGUOUS") record("FAILED", { error: problem });
      return done(problem.code === "REGISTRY_AMBIGUOUS" ? "AMBIGUOUS" : "FAILED", {
        problems: [problem], fileStatus: asset && wrote ? "UNCONFIRMED" : undefined,
      });
    }
  }

  for (const operation of plan.operations) preflight.set(operation.id, await process(operation, preflight, false));
  const apply = mode === "apply" || mode === "resume";
  if (apply) {
    remote.beginWrites?.();
    for (const operation of plan.operations) {
      const review = preflight.get(operation.id);
      const newlyResolved = review.problems.length > 0 && review.problems.every((problem) =>
        problem.code === "BLOCKED_DEPENDENCY" && problem.dependencies?.length &&
        problem.dependencies.every((id) => execution.get(id)?.target && execution.get(id).status !== "UPDATE_AVAILABLE"));
      if (["EXISTS", "UNCHANGED", "CREATED"].includes(review.status) ||
          ["FAILED", "AMBIGUOUS", "BLOCKED"].includes(review.status) && !newlyResolved) {
        execution.set(operation.id, review);
      } else {
        execution.set(operation.id, await process(operation, execution, true));
      }
    }
  }
  const results = [...(apply ? execution : preflight).values()];
  const counts = Object.fromEntries(["NEW", "EXISTS", "CREATED", "UNCHANGED", "UPDATE_AVAILABLE",
    "AMBIGUOUS", "BLOCKED", "WAITING", "FAILED", "VERIFIED"].map((status) =>
    [status, results.filter((result) => result.status === status).length]));
  const usedServices = new Set(plan.operations.filter(({ entityType }) => entityType === "FUNDING_VARIANT")
    .map(({ payload }) => payload.serviceCategoryId));
  const retainedServices = (plan.serviceCategories ?? []).filter(({ key }) => !usedServices.has(key));
  const fileCounts = { BURBOT_SQLITE: 0, REMOTE_URL: 0, CACHE: 0, LOCAL_RECOVERY: 0 };
  const entities = {};
  const fileIssues = [];
  for (const result of results) {
    if (topLevel.has(result.entityType)) {
      const entity = entities[result.entityType] ??= {};
      entity[result.status] = (entity[result.status] ?? 0) + 1;
    }
    if (Object.hasOwn(fileCounts, result.file?.via)) fileCounts[result.file.via]++;
    if (["UNAVAILABLE", "UNCONFIRMED", "UPLOAD_LIMIT"].includes(result.fileStatus)) fileIssues.push(result);
  }
  const summary = {
    version: 1, mode, source: plan.source, operations: results.length,
    totalBurbotEntities: plan.provenance?.objects.length ?? null,
    counts, existingFound: results.filter((r) => r.target && r.status !== "CREATED").length,
    verified: results.filter((r) => ["VERIFIED", "CREATED", "EXISTS", "UNCHANGED"].includes(r.status)).length,
    entities, fileCounts, fileFailures: fileIssues.length,
    missingReferences: plan.missingReferences.length,
    unsupportedFields: (plan.retainedFields?.length ?? 0) + retainedServices.length
      + results.reduce((sum, r) => sum + r.unsupported.length, 0),
    exportScope: plan.missingReferences.length ? "MISSING_DEPENDENCIES" : "NOT_DECLARED",
  };
  return {
    "summary.json": summary,
    "plan.json": { ...plan, operations: plan.operations.map((operation) => ({
      ...operation, targetFields: mappings.get(operation.id).fields, reconciliation: preflight.get(operation.id),
    })) },
    "conflicts.json": { source: plan.blockingIssues, unmapped: plan.retainedFields, retainedServices,
      entities: results.filter((row) => row.problems.length || row.unsupported.length) },
    "reconciliation.json": [...preflight.values()],
    "execution.json": [...execution.values()],
    "verification.json": results.map((r) => ({
      id: r.id, status: r.status, target: r.target, differences: r.fieldDifferences ?? [],
      problems: r.problems, unsupported: r.unsupported, file: r.file,
    })),
    "issues.json": { version: 1, source: plan.source, unavailableFiles: fileIssues,
      sourceIssues: plan.blockingIssues, operations: results.filter((row) => row.problems.length || row.unsupported.length),
      unmapped: plan.retainedFields ?? [], retainedServices },
  };
}

export async function writeReports(directory, reports) {
  for (const [name, data] of Object.entries(reports)) {
    await writePrivate(join(directory, name), JSON.stringify(data, null, 2) + "\n");
  }
}
