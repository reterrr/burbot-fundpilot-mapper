import { normalizeBurbotState } from "../burbot/normalizer.mjs";
import { buildEffectiveModel } from "./effective-recruitments.mjs";
import { webUrl } from "./support.mjs";

export const operationId = (entityType, ...parts) =>
  [entityType.toLowerCase(), ...parts.map((part) => encodeURIComponent(part))].join(":");
const index = (rows, key) => new Map(rows.map((row) => [row[key], row]));
const unique = (values) => [...new Set(values)];
const supplied = (value) => value !== null && value !== undefined && value !== "";
const assignmentTypes = new Set(["GLOWNY", "DODATKOWY"]);
const projectStatuses = new Set(["PLANOWANY", "AKTYWNY", "ZAWIESZONY", "ZAKONCZONY"]);
const recruitmentStatuses = new Set([
  "PLANOWANY",
  "OGLOSZONY",
  "AKTYWNY",
  "ZAWIESZONY",
  "ZAMKNIETY",
  "ANULOWANY",
]);
const requirements = new Set(["UNKNOWN", "REQUIRED", "CONDITIONAL", "INFORMATIONAL", "OPTIONAL"]);
const signatures = new Set(["UNKNOWN", "NOT_REQUIRED", "REQUIRED_FILE", "EXTERNAL_OPERATOR"]);

function geographyIdentityIsKnown(row) {
  if (!row.name) return false;
  if (row.type === "POLSKA") return row.name === "Polska" && !row.terytCode && !row.nutsCode;
  if (row.type === "PODREGION")
    return !row.terytCode && /^PL[A-Z0-9]{3}$/u.test(row.nutsCode ?? "");
  const patterns = {
    WOJEWODZTWO: /^\d{2}$/u,
    POWIAT: /^\d{4}$/u,
    MIASTO_NA_PRAWACH_POWIATU: /^\d{4}$/u,
    GMINA: /^\d{6}[123]$/u,
  };
  return (
    !row.nutsCode &&
    Object.hasOwn(patterns, row.type) &&
    patterns[row.type].test(row.terytCode ?? "")
  );
}

export function buildMigrationPlan(state) {
  return buildPlan(normalizeBurbotState(state));
}

export function buildPlan(model) {
  const portable = model.source.format === "portable";
  if (portable) model = buildEffectiveModel(model);
  const {
    source,
    operators,
    projects,
    recruitments,
    assignments,
    contacts,
    fundingVariants,
    geographies,
    physicalFiles,
    documentRequirements,
    serviceCategories,
    duplicateCandidates,
  } = model;
  const operations = [];
  const byOperationId = new Map();
  const blockingIssues = new Map();
  const sourceWarnings = [];
  const issuesByRow = new Map();
  const optionalIssuesByRow = new Map();
  const rowKey = (collection, key) => JSON.stringify([collection, key]);

  function rememberBlock(issue) {
    blockingIssues.set(JSON.stringify(issue), issue);
  }

  for (const issue of model.issues) {
    const key = rowKey(issue.collection, issue.sourceRowKey ?? issue.sourceObjectId);
    const optional = portable && (issue.optional || issue.code === "INVALID_EVIDENCE" ||
      /^(?:evidence|source_references)\./u.test(issue.field ?? ""));
    if (optional) sourceWarnings.push(issue);
    else rememberBlock(issue);
    const index = optional ? optionalIssuesByRow : issuesByRow;
    index.set(key, [...(index.get(key) ?? []), issue]);
  }

  const sourceIssues = (collection, key) => issuesByRow.get(rowKey(collection, key)) ?? [];

  function context(
    entityType,
    sourceObjectId,
    collection = "objects",
    sourceRowKey = sourceObjectId,
  ) {
    return {
      entityType,
      sourceObjectId,
      collection,
      sourceRowKey,
      validationWarnings: [...(optionalIssuesByRow.get(rowKey(collection, sourceRowKey)) ?? [])],
      blockingConflicts: [...sourceIssues(collection, sourceRowKey)],
    };
  }

  function block(ctx, code, message, details = {}) {
    const issue = {
      code,
      collection: ctx.collection,
      sourceObjectId: ctx.sourceObjectId,
      sourceRowKey: ctx.sourceRowKey,
      ...details,
      message,
    };
    ctx.blockingConflicts.push(issue);
    rememberBlock(issue);
  }

  function missing(ctx, field, targetType, targetId) {
    block(ctx, "MISSING_REFERENCE", "A required Burbot relationship could not be resolved.", {
      field,
      targetType,
      targetId: targetId ?? null,
    });
  }

  function warn(ctx, code, message, field) {
    ctx.validationWarnings.push({ code, message, ...(field ? { field } : {}) });
  }

  function add(ctx, keyParts, type, dependencies, requiredData, payload) {
    const id = operationId(ctx.entityType, ...keyParts);
    if (byOperationId.has(id))
      throw new Error("An operation was planned twice for the same source identity.");
    const dependencyIds = unique(dependencies).sort();
    const blockedDependencies = dependencyIds.filter((dependencyId) => {
      const dependency = byOperationId.get(dependencyId);
      if (!dependency) throw new Error("A migration dependency was planned out of order.");
      return dependency.operationType === "BLOCKED";
    });
    const blockingConflicts = [...ctx.blockingConflicts];
    if (blockedDependencies.length) {
      blockingConflicts.push({
        code: "BLOCKED_DEPENDENCY",
        message: "Resolve the blocking issues on the prerequisite operations.",
        operationIds: blockedDependencies,
        dependencies: blockedDependencies,
      });
    }
    const operation = {
      id,
      entityType: ctx.entityType,
      sourceObjectId: ctx.sourceObjectId,
      ...(ctx.collection === "objects"
        ? {}
        : { sourceRowId: payload.sourceRowId, sourceRowKey: ctx.sourceRowKey }),
      operationType: blockingConflicts.length ? "BLOCKED" : type,
      dependencies: dependencyIds,
      requiredData,
      payload,
      validationWarnings: [...ctx.validationWarnings],
      blockingConflicts,
    };
    operations.push(operation);
    byOperationId.set(id, operation);
    return id;
  }

  const operatorBySource = new Map();
  const projectById = index(projects, "sourceObjectId");
  const recruitmentById = index(recruitments, "sourceObjectId");
  const contactSources = new Set(operators.flatMap((operator) => operator.sourceObjectIds));
  const contactProblems = new Map();
  const programSites = new Set([...projects, ...recruitments].flatMap((record) =>
    [record.sourceFields.project_url, record.sourceFields.announcements_site_url, record.documentsUrl,
      record.announcementUrl, record.originalSource.url])
    .map(webUrl).filter((url) => url && (url.pathname !== "/" || url.search))
    .map((url) => url.origin + url.pathname.replace(/\/$/u, "") + url.search));
  for (const contact of contacts) {
    const contactCtx = context("OPERATOR", contact.sourceObjectId, "operatorContacts", contact.key);
    if (!contactSources.has(contact.sourceObjectId))
      missing(contactCtx, "objectId", "OPERATOR", contact.sourceObjectId);
    if (contactCtx.blockingConflicts.length) {
      contactProblems.set(contact.sourceObjectId, [
        ...(contactProblems.get(contact.sourceObjectId) ?? []),
        ...contactCtx.blockingConflicts,
      ]);
    }
  }

  for (const operator of operators) {
    const ctx = context("OPERATOR", operator.sourceObjectId);
    for (const sourceId of operator.sourceObjectIds) {
      if (sourceId !== operator.sourceObjectId)
        ctx.blockingConflicts.push(...sourceIssues("objects", sourceId));
      ctx.blockingConflicts.push(...(contactProblems.get(sourceId) ?? []));
    }
    if (!operator.name) block(ctx, "OPERATOR_NAME_REQUIRED", "The operator name is missing.");
    if (operator.ambiguousNip)
      (portable ? warn : block)(
        ctx,
        "AMBIGUOUS_OPERATOR_NIP",
        "The same NIP is recorded under different operator names.",
      );
    if (operator.sameNameCandidates.length)
      warn(
        ctx,
        "OPERATOR_NAME_MATCH",
        "Similar source operator names require review as separate identities.",
      );
    if (operator.sourceObjectIds.length > 1)
      warn(
        ctx,
        "OPERATOR_ALIASES_GROUPED",
        "Compatible source records share one normalized NIP. All source IDs and contacts are preserved.",
      );
    if (!operator.nip && supplied(operator.sourceFields.nip))
      warn(
        ctx,
        "INVALID_NIP_FORMAT",
        "The recorded NIP could not be normalized to ten digits.",
        "nip",
      );
    if (
      operator.contacts.some(
        (contact) => !["EMAIL", "PHONE"].includes(contact.kind) || !contact.value,
      )
    ) {
      warn(
        ctx,
        "INVALID_CONTACT",
        "Review an operator contact with a missing value or unsupported type.",
      );
    }
    if (
      ["EMAIL", "PHONE"].some(
        (kind) =>
          unique(
            operator.contacts
              .filter((contact) => contact.kind === kind && contact.value)
              .map((contact) => contact.value.toLowerCase()),
          ).length > 1,
      )
    ) {
      warn(
        ctx,
        "ADDITIONAL_OPERATOR_CONTACTS",
        "Confirm placement for the additional source contacts.",
      );
    }
    if (unique(operator.sources.map((record) => record.website).filter(Boolean)).length > 1) {
      warn(
        ctx,
        "OPERATOR_WEBSITE_OPTIONS",
        "Choose a primary website from the grouped source records.",
        "website",
      );
    }
    if (operator.website && !webUrl(operator.website))
      warn(ctx, "OPERATOR_WEBSITE_FORMAT", "Review the operator website URL.", "website");
    const type = ctx.validationWarnings.some((entry) => entry.code !== "OPERATOR_ALIASES_GROUPED")
      ? "REVIEW_REQUIRED"
      : "REQUIRES_EXTERNAL_LOOKUP";
    const plannedId = add(
      ctx,
      [operator.sourceObjectId],
      type,
      [],
      { name: operator.name },
      { ...operator, rejectedWebsites: operator.sources.map(({ website }) => website).filter((website) => {
        const url = webUrl(website);
        return url && programSites.has(url.origin + url.pathname.replace(/\/$/u, "") + url.search);
      }) },
    );
    for (const sourceId of operator.sourceObjectIds) {
      operatorBySource.set(sourceId, {
        sourceObjectId: operator.sourceObjectId,
        operationId: plannedId,
      });
    }
  }

  for (const row of assignments) {
    if (projectById.has(row.sourceObjectId) || recruitmentById.has(row.sourceObjectId)) continue;
    missing(
      context("OPERATOR_ASSIGNMENT", row.sourceObjectId, "operatorAssignments", row.key),
      "objectId",
      "PROJECT_OR_RECRUITMENT",
      row.sourceObjectId,
    );
  }
  for (const service of serviceCategories) {
    if (projectById.has(service.sourceObjectId)) continue;
    missing(
      context("SERVICE_CATEGORY", service.sourceObjectId, "serviceCategories", service.key),
      "objectId",
      "PROJECT",
      service.sourceObjectId,
    );
  }

  function linkOperators(owner, ctx) {
    const seen = new Set();
    const linked = owner.operatorAssignments.map((assignment) => {
      const operator = operatorBySource.get(assignment.operatorId);
      const assignmentCtx = context(
        "OPERATOR_ASSIGNMENT",
        owner.sourceObjectId,
        "operatorAssignments",
        assignment.key,
      );
      if (!operator && !(portable && assignment.assignmentType === "DODATKOWY"))
        missing(assignmentCtx, "operatorId", "OPERATOR", assignment.operatorId);
      if (!assignmentTypes.has(assignment.assignmentType))
        block(
          assignmentCtx,
          "UNKNOWN_ASSIGNMENT_TYPE",
          "The operator assignment type is missing or unknown.",
        );
      if (seen.has(assignment.operatorId) && !(portable && assignment.assignmentType === "DODATKOWY"))
        block(
          assignmentCtx,
          "DUPLICATE_OPERATOR_ASSIGNMENT",
          "The same source operator is assigned more than once to this object.",
        );
      seen.add(assignment.operatorId);
      if (portable && assignment.assignmentType === "DODATKOWY") {
        ctx.validationWarnings.push(...assignmentCtx.blockingConflicts.map((entry) => ({ ...entry, optional: true })));
      } else {
        ctx.blockingConflicts.push(...assignmentCtx.blockingConflicts);
      }
      ctx.validationWarnings.push(...assignmentCtx.validationWarnings);
      return {
        ...assignment,
        canonicalOperatorId: operator?.sourceObjectId ?? null,
        operatorOperationId: operator?.operationId ?? null,
      };
    });
    const legacy = owner.sourceFields.operator_id;
    if (supplied(legacy) && !linked.some((assignment) => assignment.operatorId === legacy)) {
      warn(
        ctx,
        "LEGACY_OPERATOR_DISAGREES",
        "The legacy operator reference differs from the explicit assignments.",
        "operator_id",
      );
    }
    return linked;
  }

  const projectScopes = new Map();
  const sharedProjects = [];
  for (const project of projects) {
    const ctx = context("OPERATOR_PROJECT", project.sourceObjectId);
    if (!project.name) block(ctx, "PROJECT_NAME_REQUIRED", "The operator project name is missing.");
    if (!project.operatorAssignments.length) missing(ctx, "operatorAssignments", "OPERATOR", null);
    if (!projectStatuses.has(project.status) || !["B2B", "B2C"].includes(project.projectType)) {
      warn(
        ctx,
        "PROJECT_CLASSIFICATION_REVIEW",
        "Review the stored project type and status mapping.",
      );
    }
    const relationships = linkOperators(project, ctx);
    const byOperator = new Map();
    const main = relationships.filter(({ assignmentType }) => assignmentType === "GLOWNY");
    if (portable && (main.length !== 1 || !main[0].operatorOperationId)) {
      block(ctx, "PROJECT_MAIN_OPERATOR_REQUIRED", "Confirm exactly one main operator for the FundPilot project.");
    }
    for (const assignment of portable ? main.slice(0, 1) : relationships) {
      const identity = assignment.canonicalOperatorId ?? assignment.operatorId;
      byOperator.set(identity, [...(byOperator.get(identity) ?? []), assignment]);
    }
    if (!byOperator.size) byOperator.set(null, []);
    const scopes = new Map();
    for (const [operatorId, scopeAssignments] of byOperator) {
      const operatorOperationId = scopeAssignments[0]?.operatorOperationId ?? null;
      const keyParts =
        operatorId === null ? [project.sourceObjectId] : [project.sourceObjectId, operatorId];
      const plannedId = add(
        ctx,
        keyParts,
        ctx.validationWarnings.length ? "REVIEW_REQUIRED" : "REQUIRES_EXTERNAL_LOOKUP",
        operatorOperationId ? [operatorOperationId] : [],
        { name: project.name, operatorOperationId },
        {
          ...project,
          operatorAssignments: relationships,
          scopedOperatorId: operatorId,
          scopedOperatorAssignments: scopeAssignments,
        },
      );
      scopes.set(operatorId, plannedId);
    }
    projectScopes.set(project.sourceObjectId, scopes);
    if (
      !portable && unique(relationships.map((assignment) => assignment.canonicalOperatorId).filter(Boolean))
        .length > 1
    ) {
      sharedProjects.push({ project, scopes });
    }
  }
  for (const { project, scopes } of sharedProjects) {
    const ctx = context("SHARED_PROJECT_RELATIONSHIP", project.sourceObjectId);
    const operatorProjectOperationIds = [...scopes.values()].sort();
    warn(
      ctx,
      "SHARED_PROGRAM_MAPPING",
      "Confirm whether the operator projects belong to one FundPilot program or shared grouping.",
    );
    add(
      ctx,
      [project.sourceObjectId],
      "REVIEW_REQUIRED",
      operatorProjectOperationIds,
      { operatorProjectOperationIds },
      {
        name: project.name,
        projectCode: project.code,
        operatorProjectOperationIds,
        optional: true,
      },
    );
  }

  const recruitmentOperations = new Map();
  const recruitmentOperators = new Map();
  for (const recruitment of recruitments) {
    const ctx = context("RECRUITMENT", recruitment.sourceObjectId);
    if (!recruitment.workingName)
      block(ctx, "RECRUITMENT_NAME_REQUIRED", "The recruitment working name is missing.");
    if (!projectById.has(recruitment.projectId))
      missing(ctx, "projectId", "PROJECT", recruitment.projectId);
    if (!recruitment.operatorAssignments.length)
      missing(ctx, "operatorAssignments", "OPERATOR", null);
    const relationships = linkOperators(recruitment, ctx);
    recruitmentOperators.set(recruitment.sourceObjectId, relationships);
    const mainAssignments = relationships.filter((assignment) => assignment.assignmentType === "GLOWNY");
    const mainIds = unique(
      mainAssignments
        .map((assignment) => assignment.canonicalOperatorId)
        .filter(Boolean),
    );
    const mainOperatorId = mainIds.length === 1 && (!portable || mainAssignments.length === 1) ? mainIds[0] : null;
    if (!mainOperatorId)
      block(
        ctx,
        "MAIN_OPERATOR_REQUIRED",
        "Exactly one resolved main operator is needed for the recruitment scope.",
      );
    const scopes = projectScopes.get(recruitment.projectId);
    const projectOperationId = scopes?.get(mainOperatorId) ?? null;
    if (scopes && mainOperatorId && !projectOperationId) {
      block(
        ctx,
        "RECRUITMENT_PROJECT_SCOPE_MISMATCH",
        "The recruitment main operator does not own its planned operator project.",
        { targetId: recruitment.projectId },
      );
    }
    if (relationships.some((assignment) => assignment.assignmentType === "DODATKOWY")) {
      warn(
        ctx,
        "ADDITIONAL_RECRUITMENT_OPERATORS",
        "Confirm how FundPilot represents additional recruitment operators.",
      );
    }
    if (!recruitmentStatuses.has(recruitment.status))
      warn(ctx, "RECRUITMENT_STATUS_REVIEW", "Review the source recruitment status mapping.");
    ctx.validationWarnings.push(...recruitment.dates.issues);
    for (const [side, planned] of Object.entries(recruitment.dates.planned)) {
      const bounds = Object.values({ ...planned.legacy }).concat(
        Object.values(planned.from),
        Object.values(planned.to),
        planned.time,
      );
      if (!recruitment.dates.exact[`${side}Date`] && bounds.some(supplied)) {
        warn(
          ctx,
          "PLANNED_DATE_MAPPING",
          "Confirm the FundPilot fields for the source planned window.",
          side,
        );
      }
    }
    const dependencies = (portable ? mainAssignments : relationships)
      .map((assignment) => assignment.operatorOperationId)
      .filter(Boolean);
    if (projectOperationId) dependencies.push(projectOperationId);
    const plannedId = add(
      ctx,
      [recruitment.sourceObjectId],
      ctx.validationWarnings.length ? "REVIEW_REQUIRED" : "REQUIRES_EXTERNAL_LOOKUP",
      dependencies,
      {
        workingName: recruitment.workingName,
        mainOperatorId,
        operatorProjectOperationId: projectOperationId,
      },
      {
        ...recruitment,
        operatorAssignments: relationships,
        mainOperatorId,
        operatorProjectOperationId: projectOperationId,
      },
    );
    recruitmentOperations.set(recruitment.sourceObjectId, plannedId);
  }

  const conditionOperations = new Map();
  for (const recruitment of recruitments) {
    const ctx = context("RECRUITMENT_CONDITIONS", recruitment.sourceObjectId);
    const recruitmentOperationId = recruitmentOperations.get(recruitment.sourceObjectId);
    if (Object.values(recruitment.conditions.legacySubsidy).some(supplied)) {
      warn(
        ctx,
        "LEGACY_OBJECT_SUBSIDY",
        "Review object-level subsidy values alongside the explicit funding variants.",
      );
    }
    const plannedId = add(
      ctx,
      [recruitment.sourceObjectId],
      ctx.validationWarnings.length ? "REVIEW_REQUIRED" : "CREATE_CANDIDATE",
      [recruitmentOperationId],
      { recruitmentOperationId },
      {
        ...recruitment.conditions,
        closing: recruitment.closing,
        originalSource: recruitment.originalSource,
        relatedGeographyKeys: recruitment.related.geographies,
        conditionOrigins: recruitment.conditionOrigins,
      },
    );
    conditionOperations.set(recruitment.sourceObjectId, plannedId);
  }

  function ownerDependencies(
    row,
    ctx,
    { operatorId, conditions = false, allowOperator = false } = {},
  ) {
    const sourceId = row.sourceObjectId;
    const scopes = projectScopes.get(sourceId);
    if (scopes) {
      const scoped = scopes.get(operatorBySource.get(operatorId)?.sourceObjectId);
      if (scoped) return [scoped];
      if (scopes.size > 1)
        warn(
          ctx,
          "PROJECT_PLACEMENT_REVIEW",
          "Confirm placement across the candidate operator-specific projects.",
        );
      return [...scopes.values()];
    }
    if (recruitmentOperations.has(sourceId)) {
      return [conditions && !portable ? conditionOperations.get(sourceId) : recruitmentOperations.get(sourceId)];
    }
    if (allowOperator && operatorBySource.has(sourceId)) {
      warn(
        ctx,
        "OPERATOR_FILE_PLACEMENT",
        "Confirm whether FundPilot supports files directly on an operator.",
      );
      return [operatorBySource.get(sourceId).operationId];
    }
    missing(
      ctx,
      "objectId",
      allowOperator ? "BUSINESS_OBJECT" : "PROJECT_OR_RECRUITMENT",
      sourceId,
    );
    return [];
  }

  const servicesById = index(serviceCategories, "key");
  for (const variant of fundingVariants) {
    const ctx = context("FUNDING_VARIANT", variant.sourceObjectId, "financingRules", variant.key);
    const dependencies = ownerDependencies(variant, ctx, { conditions: true });
    const category = servicesById.get(variant.serviceCategoryId);
    if (supplied(variant.sourceFields.service_category_id) && !category) {
      missing(
        ctx,
        "serviceCategoryId",
        "SERVICE_CATEGORY",
        variant.sourceFields.service_category_id,
      );
    } else if (category) {
      ctx.blockingConflicts.push(...sourceIssues("serviceCategories", category.key));
      const projectId =
        recruitmentById.get(variant.sourceObjectId)?.projectId ?? variant.sourceObjectId;
      if (category.sourceObjectId !== projectId) {
        block(
          ctx,
          "SERVICE_CATEGORY_PROJECT_MISMATCH",
          "The funding variant refers to a service outside its source project.",
          { targetId: category.key },
        );
      }
    }
    const { min, max } = variant.subsidyPercent;
    if (typeof min === "number" && typeof max === "number" && min > max) {
      block(ctx, "INVALID_SUBSIDY_RANGE", "The minimum subsidy percentage exceeds the maximum.");
    }
    warn(
      ctx,
      "FUNDING_FORM_MAPPING",
      "Review applicant category, service type, subsidy alternatives, contributions, and caps against the FundPilot variant form.",
    );
    add(
      ctx,
      [variant.key],
      "REVIEW_REQUIRED",
      dependencies,
      { ownerOperationIds: dependencies },
      { ...variant, serviceCategory: category ?? null },
    );
  }

  const exclusions = new Map();
  const geographyRows = portable ? [...geographies.filter(({ role }) => role === "WYKLUCZA"),
    ...geographies.filter(({ role }) => role !== "WYKLUCZA")] : geographies;
  for (const row of geographyRows) {
    const ctx = context("GEOGRAPHY", row.sourceObjectId, "geographies", row.key);
    const dependencies = ownerDependencies(row, ctx, {
      operatorId: row.operatorId,
      conditions: true,
    });
    if (portable && row.role === "OBEJMUJE") dependencies.push(...(exclusions.get(row.sourceObjectId) ?? []));
    if (!["OBEJMUJE", "WYKLUCZA"].includes(row.role))
      block(
        ctx,
        "UNKNOWN_GEOGRAPHY_ROLE",
        "The geography inclusion or exclusion role is missing or unknown.",
      );
    if (!geographyIdentityIsKnown(row))
      warn(ctx, "GEOGRAPHY_IDENTITY_REVIEW", "Review a missing or legacy TERYT or NUTS identity.");
    if (row.operatorId && !portable) {
      const operator = operatorBySource.get(row.operatorId);
      if (!operator) missing(ctx, "operatorId", "OPERATOR", row.operatorId);
      else {
        dependencies.push(operator.operationId);
        const ownerAssignments =
          recruitmentOperators.get(row.sourceObjectId) ??
          projectById.get(row.sourceObjectId)?.operatorAssignments ??
          [];
        if (!ownerAssignments.some((assignment) => assignment.operatorId === row.operatorId)) {
          block(
            ctx,
            "GEOGRAPHY_OPERATOR_NOT_ASSIGNED",
            "The geography operator is not assigned to its owner.",
            { targetId: row.operatorId },
          );
        }
      }
    } else if (!row.operatorId && !portable) {
      warn(ctx, "UNSCOPED_GEOGRAPHY", "The source geography has no explicit operator scope.");
    }
    warn(
      ctx,
      "GEOGRAPHY_FORM_MAPPING",
      "Confirm how to represent operator-scoped TERYT or NUTS geography in FundPilot.",
    );
    const plannedId = add(ctx, [row.key], "REVIEW_REQUIRED", dependencies, { type: row.type, role: row.role }, row);
    if (portable && row.role === "WYKLUCZA" && row.mainScope) {
      const current = exclusions.get(row.sourceObjectId) ?? [];
      current.push(plannedId);
      exclusions.set(row.sourceObjectId, current);
    }
  }

  const filesById = index(physicalFiles, "key");
  const fileOperations = new Map();
  for (const file of physicalFiles) {
    const ctx = context("PHYSICAL_FILE", file.sourceObjectId, "fileSources", file.key);
    const dependencies = ownerDependencies(file, ctx, { allowOperator: true, conditions: true });
    if (!file.name) block(ctx, "FILE_NAME_REQUIRED", "The physical file name is missing.");
    if (!webUrl(file.url))
      block(
        ctx,
        "INVALID_FILE_URL",
        "A physical file requires an absolute HTTP(S) URL without embedded credentials.",
      );
    if (!file.fileType || file.fileType === "OTHER")
      warn(ctx, "FILE_TYPE_REVIEW", "Confirm how FundPilot handles the physical file type.");
    const plannedId = add(
      ctx,
      [file.key],
      ctx.validationWarnings.length ? "REVIEW_REQUIRED" : "CREATE_CANDIDATE",
      dependencies,
      { name: file.name, url: file.url },
      { ...file, placementOperationIds: dependencies },
    );
    fileOperations.set(file.key, plannedId);
  }

  for (const document of documentRequirements) {
    const ctx = context(
      "DOCUMENT_REQUIREMENT",
      document.sourceObjectId,
      "documentRequirements",
      document.key,
    );
    const dependencies = ownerDependencies(document, ctx, { conditions: true });
    if (!document.label)
      block(ctx, "DOCUMENT_LABEL_REQUIRED", "The logical requirement label is missing.");
    if (!requirements.has(document.requirement))
      block(
        ctx,
        "INVALID_DOCUMENT_REQUIREMENT",
        "The document requirement classification is unknown.",
      );
    if (document.requirement === "CONDITIONAL" && !document.condition)
      block(ctx, "DOCUMENT_CONDITION_REQUIRED", "A conditional requirement needs condition text.");
    if (document.fulfillmentMode === "OPERATOR_TEMPLATE") {
      if (!document.originalFileSourceId)
        missing(ctx, "originalFileSourceId", "PHYSICAL_FILE", null);
    } else if (document.fulfillmentMode === "WITHOUT_OPERATOR_TEMPLATE") {
      if (document.originalFileSourceId)
        block(
          ctx,
          "DOCUMENT_TEMPLATE_CONTRADICTION",
          "A requirement marked without an operator template carries an original-file link.",
        );
      warn(
        ctx,
        "DOCUMENT_DELIVERY_MAPPING",
        "Review the no-template delivery stage, responsibility, and expected evidence mapping.",
      );
    } else {
      block(ctx, "UNKNOWN_DOCUMENT_FULFILLMENT", "The document fulfillment mode is unsupported.");
    }
    if (document.fulfillmentModeInferred)
      warn(
        ctx,
        "LEGACY_DOCUMENT_FULFILLMENT",
        "Confirm the fulfillment mode inferred from the presence of a legacy original-file link.",
      );
    if (
      !signatures.has(document.signatureRequirement) ||
      ["UNKNOWN", "OPTIONAL"].includes(document.requirement) ||
      document.signatureRequirement === "UNKNOWN"
    ) {
      warn(
        ctx,
        "DOCUMENT_CLASSIFICATION_REVIEW",
        "Review the requirement and signature classification.",
      );
    }
    const rawSourceIds = document.sourceFields.source_file_source_ids;
    if (
      supplied(rawSourceIds) &&
      (!Array.isArray(rawSourceIds) ||
        rawSourceIds.some((id) => typeof id !== "string" || !id.trim()))
    ) {
      block(
        ctx,
        "INVALID_DOCUMENT_FILE_REFERENCES",
        "The stored source-file references must be stable Burbot file IDs.",
      );
    }
    const fileIds = unique([document.originalFileSourceId, ...document.sourceFileSourceIds].filter(Boolean));
    const fileOperationIds = [];
    const optionalFileOperationIds = [];
    const projectId = recruitmentById.get(document.sourceObjectId)?.projectId;
    for (const fileId of fileIds) {
      const file = filesById.get(fileId);
      const field =
        fileId === document.originalFileSourceId ? "originalFileSourceId" : "sourceFileSourceIds";
      if (!file) {
        if (portable && field === "sourceFileSourceIds") warn(ctx, "DOCUMENT_EVIDENCE_FILE_UNAVAILABLE",
          "Zachowano odsyłacz do niedostępnego pliku dowodowego.", field);
        else missing(ctx, field, "PHYSICAL_FILE", fileId);
      } else {
        if (file.sourceObjectId !== document.sourceObjectId && file.sourceObjectId !== projectId) {
          block(
            ctx,
            "UNRELATED_DOCUMENT_FILE",
            "The file belongs to neither the requirement owner nor its linked project.",
            { field, targetId: fileId },
          );
        }
        (portable && field === "sourceFileSourceIds" ? optionalFileOperationIds : fileOperationIds)
          .push(fileOperations.get(fileId));
      }
    }
    add(
      ctx,
      [document.key],
      ctx.validationWarnings.length ? "REVIEW_REQUIRED" : "CREATE_CANDIDATE",
      [...dependencies, ...fileOperationIds],
      { label: document.label, fulfillmentMode: document.fulfillmentMode },
      { ...document, fileOperationIds, optionalFileOperationIds },
    );
  }

  const blocks = [...blockingIssues.values()];
  const missingReferences = blocks.filter((issue) => issue.code === "MISSING_REFERENCE");
  const counts = {
    operators: operators.length,
    sourceOperators: contactSources.size,
    projects: projects.length,
    operatorProjects: operations.filter((operation) => operation.entityType === "OPERATOR_PROJECT")
      .length,
    recruitments: recruitments.length,
    fundingVariants: fundingVariants.length,
    physicalFileSources: physicalFiles.length,
    documentRequirements: documentRequirements.length,
    requirementsWithoutTemplates: documentRequirements.filter(
      (document) => document.fulfillmentMode === "WITHOUT_OPERATOR_TEMPLATE",
    ).length,
    duplicateCandidates: duplicateCandidates.length,
    missingReferences: missingReferences.length,
    blockingMappingIssues: blocks.length,
  };
  const operationTypes = Object.fromEntries(
    ["CREATE_CANDIDATE", "REQUIRES_EXTERNAL_LOOKUP", "REVIEW_REQUIRED", "BLOCKED"].map((type) => [
      type,
      operations.filter((operation) => operation.operationType === type).length,
    ]),
  );
  return {
    plan: {
      version: 1,
      source,
      operations,
      serviceCategories,
      ...(model.provenance && { provenance: model.provenance, retainedFields: model.retainedFields }),
      ...(model.recoveredDependencies?.length && { recoveredDependencies: model.recoveredDependencies }),
      ...(portable && { effectiveRecruitments: model.effectiveRecruitments, inheritanceLosses: model.inheritanceLosses,
        sourceWarnings }),
      duplicateCandidates,
      missingReferences,
      blockingIssues: blocks,
    },
    summary: { version: 1, source, counts, operationTypes },
  };
}
