import { createHash } from "node:crypto";

import { validateBurbotState } from "./state-reader.mjs";

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);
const id = (value) => (text(value) === null ? null : value);
const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const byKey = (a, b) => compareText(a.key, b.key);
const nameKey = (name) => name?.normalize("NFKC").replace(/\s+/gu, " ").toLowerCase();

function canonicalJson(value) {
  return JSON.stringify(value, (_, entry) =>
    isRecord(entry)
      ? Object.fromEntries(
          Object.keys(entry)
            .sort()
            .map((key) => [key, entry[key]]),
        )
      : entry,
  );
}

function groupBy(rows, keyOf) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

function legacyRowKey(row, collection) {
  const semanticKey =
    id(row.importKey) ?? (collection === "documentRequirements" ? id(row.document_type_key) : null);
  const identity = semanticKey ? [row.objectId, semanticKey] : row;
  return `legacy:${createHash("sha256").update(canonicalJson(identity)).digest("hex")}`;
}

function uniqueRows(rows, collection, issues) {
  const isObject = collection === "objects";
  const unique = new Map();
  for (const row of rows) {
    const objectId = isObject ? id(row?.id) : id(row?.objectId);
    if (!isRecord(row) || !objectId || (isObject && !isRecord(row.values))) {
      issues.push({
        code: "INVALID_SOURCE_ROW",
        collection,
        sourceObjectId: objectId,
        message: "A source row is missing its owner, stable identity, or business values.",
      });
      continue;
    }
    const sourceRowId = id(row.id);
    const key = sourceRowId ?? legacyRowKey(row, collection);
    const previous = unique.get(key);
    const entry = { key, sourceRowId, sourceObjectId: objectId, row, occurrences: 1 };
    if (previous) {
      // Use one operation for a repeated source identity and block it for review.
      const selected =
        compareText(canonicalJson(row), canonicalJson(previous.row)) < 0 ? entry : previous;
      selected.occurrences = previous.occurrences + 1;
      unique.set(key, selected);
    } else {
      unique.set(key, entry);
    }
  }
  const entries = [...unique.values()].sort(byKey);
  for (const entry of entries) {
    if (entry.occurrences > 1) {
      issues.push({
        code: "DUPLICATE_SOURCE_ID",
        collection,
        sourceObjectId: entry.sourceObjectId,
        sourceRowKey: entry.key,
        occurrences: entry.occurrences,
        message:
          "Multiple source rows use the same identity. Review the original records before migration.",
      });
    }
  }
  return entries;
}

function rowIdentity({ key, sourceRowId, sourceObjectId, row }) {
  return { key, sourceRowId, sourceObjectId, importKey: id(row.importKey) };
}

function originalSource(object) {
  return { url: text(object.sourceUrl), importKey: id(object.importKey) };
}

function normalizedNip(value) {
  const raw =
    typeof value === "number" && Number.isSafeInteger(value) ? String(value) : text(value);
  if (!raw) return null;
  const number = raw.replace(/^PL\s*/iu, "").replace(/[\s-]/gu, "");
  return /^\d{10}$/u.test(number) ? number : null;
}

function normalizeOperator(object, rows) {
  const { values } = object;
  const contacts = rows.map((entry) => ({
    ...rowIdentity(entry),
    kind: text(entry.row.kind),
    variantNo: entry.row.variant_no ?? null,
    value: text(entry.row.value),
  }));
  // Keep old scalar contacts when they carry a value absent from the newer rows.
  for (const [kind, legacyValue] of [
    ["EMAIL", values.email],
    ["PHONE", values.phone ?? values.telefon],
  ]) {
    for (const value of text(legacyValue)
      ?.split(/[;\r\n]+/u)
      .map((part) => part.trim())
      .filter(Boolean) ?? []) {
      if (
        contacts.some(
          (contact) =>
            contact.kind === kind && contact.value?.toLowerCase() === value.toLowerCase(),
        )
      )
        continue;
      contacts.push({ sourceRowId: null, sourceObjectId: object.id, kind, variantNo: null, value });
    }
  }
  contacts.sort(
    (a, b) =>
      compareText(a.kind ?? "", b.kind ?? "") ||
      (Number.isSafeInteger(a.variantNo) ? a.variantNo : Infinity) -
        (Number.isSafeInteger(b.variantNo) ? b.variantNo : Infinity) ||
      compareText(a.sourceRowId ?? "", b.sourceRowId ?? "") ||
      compareText(a.value ?? "", b.value ?? ""),
  );
  return {
    sourceObjectId: object.id,
    name: text(values.name) ?? text(object.label),
    nip: normalizedNip(values.nip),
    website: text(values.website),
    email: contacts.find((contact) => contact.kind === "EMAIL" && contact.value)?.value ?? null,
    phone: contacts.find((contact) => contact.kind === "PHONE" && contact.value)?.value ?? null,
    contacts,
    originalSource: originalSource(object),
    sourceFields: structuredClone(values),
  };
}

function operatorGroups(operators) {
  const duplicateCandidates = [];
  const groups = [];
  for (const [nip, records] of groupBy(operators, (operator) => operator.nip)) {
    const names = new Set(records.map((operator) => nameKey(operator.name)).filter(Boolean));
    const ambiguous = Boolean(nip && records.length > 1 && names.size > 1);
    if (nip && records.length > 1) {
      duplicateCandidates.push({
        entityType: "OPERATOR",
        basis: "NIP",
        sourceObjectIds: records.map((operator) => operator.sourceObjectId),
        resolution: ambiguous ? "REVIEW_REQUIRED" : "GROUPED_BY_NIP",
      });
    }
    for (const sources of nip && !ambiguous ? [records] : records.map((operator) => [operator])) {
      const [canonical] = sources;
      const pick = (field) => sources.find((operator) => operator[field] !== null)?.[field] ?? null;
      groups.push({
        ...canonical,
        name: pick("name"),
        website: pick("website"),
        email: pick("email"),
        phone: pick("phone"),
        contacts: sources.flatMap((operator) => operator.contacts),
        sourceObjectIds: sources.map((operator) => operator.sourceObjectId),
        sources,
        ambiguousNip: ambiguous,
        sameNameCandidates: [],
      });
    }
  }
  groups.sort((a, b) => compareText(a.sourceObjectId, b.sourceObjectId));
  for (const [name, matches] of groupBy(groups, (operator) => nameKey(operator.name))) {
    if (!name || matches.length < 2) continue;
    const sourceObjectIds = matches.flatMap((operator) => operator.sourceObjectIds).sort();
    duplicateCandidates.push({
      entityType: "OPERATOR",
      basis: "NAME",
      sourceObjectIds,
      resolution: "REVIEW_REQUIRED",
    });
    for (const operator of matches) {
      operator.sameNameCandidates = matches
        .filter((entry) => entry !== operator)
        .flatMap((entry) => entry.sourceObjectIds)
        .sort();
    }
  }
  return { operators: groups, duplicateCandidates };
}

function assignmentsFor(object, assignments) {
  if (!assignments.length && id(object.values.operator_id)) {
    return [
      {
        sourceRowId: null,
        sourceObjectId: object.id,
        operatorId: object.values.operator_id,
        assignmentType: "GLOWNY",
        source: "legacy_operator_id",
      },
    ];
  }
  return assignments;
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value ?? "")) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function recruitmentDates(values) {
  const dates = {
    exact: { startDate: null, startTime: null, endDate: null, endTime: null },
    planned: {},
    legacyRanges: {},
    issues: [],
  };
  for (const [side, dateKey, otherBoundKey, timeKey, legacyPrefix] of [
    ["start", "dataRozpoczeciaOd", "dataRozpoczeciaDo", "godzinaRozpoczecia", "planowanyStart"],
    ["end", "dataZakonczeniaDo", "dataZakonczeniaOd", "godzinaZakonczenia", "planowanyKoniec"],
  ]) {
    const date = text(values[dateKey]);
    const otherBound = text(values[otherBoundKey]);
    const time = text(values[timeKey]);
    if (otherBound && otherBound !== date) {
      dates.legacyRanges[side] =
        side === "start" ? { from: date, to: otherBound } : { from: otherBound, to: date };
      dates.issues.push({
        code: "LEGACY_DATE_RANGE",
        field: side,
        message: "Legacy interval bounds require review before using an exact date.",
      });
    } else if (date && validDate(date)) {
      dates.exact[`${side}Date`] = date;
    } else if (values[dateKey] != null && values[dateKey] !== "") {
      dates.issues.push({
        code: "INVALID_EXACT_DATE",
        field: dateKey,
        message: "The source exact date is invalid.",
      });
    }
    if (time && /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/u.test(time)) {
      dates.exact[`${side}Time`] = time;
    } else if (values[timeKey] != null && values[timeKey] !== "") {
      dates.issues.push({
        code: "INVALID_EXACT_TIME",
        field: timeKey,
        message: "The source exact time is invalid.",
      });
    }

    const prefix = `planned_${side}`;
    const planned = {
      from: {},
      to: {},
      time: text(values[`${prefix}_time`]),
      legacy: {
        date: values[`${prefix}_date`] ?? null,
        year: values[`${legacyPrefix}Rok`] ?? values[`${prefix}_year`] ?? null,
        month: values[`${legacyPrefix}Miesiac`] ?? values[`${prefix}_month`] ?? null,
        week: values[`${legacyPrefix}Tydzien`] ?? values[`${prefix}_week`] ?? null,
        quarter: values[`${legacyPrefix}Kwartal`] ?? values[`${prefix}_quarter`] ?? null,
      },
    };
    for (const field of ["date", "year", "month", "week", "quarter", "time"]) {
      planned.from[field] = values[`${prefix}_low_${field}`] ?? null;
      planned.to[field] = values[`${prefix}_ceil_${field}`] ?? null;
    }
    dates.planned[side] = planned;
  }
  return dates;
}

function businessConditions(values) {
  return {
    eligibleEntities: text(values.eligible_entities),
    fundingConditions: text(values.funding_conditions),
    fundingRules: text(values.funding_rules),
    applicationInstructions: text(values.application_instructions),
    fundingVerifiedAt: text(values.funding_verified_at),
    fundingVerificationUrl: text(values.funding_verification_url),
    legacySubsidy: {
      exact: values.refund_percent ?? null,
      min: values.refund_percent_min ?? null,
      max: values.refund_percent_max ?? null,
    },
  };
}

function normalizeFunding(entry) {
  const { row } = entry;
  return {
    ...rowIdentity(entry),
    variantNo: row.variant_no ?? null,
    applicantCategory: row.applicant_category ?? null,
    companySize: row.company_size ?? null,
    serviceCategoryId: id(row.service_category_id),
    subsidyPercent: {
      exact: row.refund_percent ?? null,
      base: row.refund_percent_base ?? null,
      standard: row.refund_percent_standard ?? null,
      min: row.refund_percent_min ?? null,
      average: row.refund_percent_avg ?? null,
      max: row.refund_percent_max ?? null,
    },
    ownContribution: {
      form: row.own_contribution_form ?? null,
      minPercent: row.own_contribution_percent_min ?? null,
      standardPercent: row.own_contribution_percent_standard ?? null,
    },
    capsPln: {
      perCompany: row.max_amount_pln ?? null,
      perPerson: row.max_per_person_pln ?? null,
      serviceValue: row.max_service_value_pln ?? null,
      standardRefund: row.max_refund_standard_pln ?? null,
      maxRefund: row.max_refund_max_pln ?? null,
    },
    notes: text(row.notes),
    sourceFields: structuredClone(row),
  };
}

function normalizeFile(entry) {
  const { row } = entry;
  return {
    ...rowIdentity(entry),
    name: text(row.name),
    displayName: text(row.display_name),
    fileType: text(row.fileType),
    url: text(row.url),
    sourcePageUrl: text(row.sourcePageUrl),
    addedAt: text(row.addedAt),
    purpose: text(row.purpose),
    hasFields: typeof row.has_fields === "boolean" ? row.has_fields : null,
    intendedUse: text(row.intended_use),
    clientRequirement: text(row.client_requirement),
    signatureRequirement: text(row.signature_requirement),
    condition: text(row.condition),
    versionLabel: text(row.version_label),
    sourceFields: structuredClone(row),
  };
}

function normalizeDocument(entry) {
  const { row } = entry;
  const originalFileSourceId = id(row.original_file_source_id);
  const fulfillmentMode = text(row.fulfillment_mode);
  return {
    ...rowIdentity(entry),
    label: text(row.label) ?? text(row.document_type_key),
    displayName: text(row.display_name) ?? text(row.label),
    purpose: text(row.purpose) ?? text(row.notes),
    physicalPurpose: text(row.physical_purpose),
    intendedUse: text(row.intended_use) ?? text(row.purpose),
    hasFields: typeof row.has_fields === "boolean" ? row.has_fields : null,
    requirement: text(row.requirement) ?? "UNKNOWN",
    fulfillmentMode:
      fulfillmentMode ?? (originalFileSourceId ? "OPERATOR_TEMPLATE" : "WITHOUT_OPERATOR_TEMPLATE"),
    fulfillmentModeInferred: fulfillmentMode === null,
    condition: text(row.condition),
    signatureRequirement: text(row.signature_requirement) ?? "UNKNOWN",
    deliveryStage: text(row.delivery_stage),
    responsibility: text(row.responsibility),
    requiredEvidence: text(row.required_evidence),
    originalFileSourceId,
    sourceFileSourceIds: Array.isArray(row.source_file_source_ids)
      ? [...new Set(row.source_file_source_ids.map(id).filter(Boolean))].sort()
      : [],
    sourceUrl: text(row.source_url),
    sourceDescription: text(row.source_description),
    versionLabel: text(row.version_label),
    sourceFields: structuredClone(row),
  };
}

function normalizeGeography(entry) {
  const { row } = entry;
  return {
    ...rowIdentity(entry),
    operatorId: id(row.operatorId),
    type: text(row.type),
    role: text(row.role),
    name: text(row.name),
    terytCode: text(row.terytCode),
    nutsCode: text(row.nutsCode),
    legacyValue: row.value ?? null,
    copiedFromProjectId: id(row.copiedFromProjectId),
    copiedFromGeographyId: id(row.copiedFromGeographyId),
    sourceFields: structuredClone(row),
  };
}

export function normalizeBurbotState(input) {
  const state = validateBurbotState(input);
  return normalizeWorkspace(state, { version: state.version, revision: state.revision });
}

export function normalizeWorkspace(state, source, inputIssues = []) {
  const issues = [...inputIssues];
  const objects = uniqueRows(state.objects, "objects", issues).map(({ row }) => row);
  const assignments = uniqueRows(state.operatorAssignments, "operatorAssignments", issues).map(
    (entry) => ({
      ...rowIdentity(entry),
      operatorId: id(entry.row.operatorId),
      assignmentType: text(entry.row.operatorType),
    }),
  );
  const contactRows = uniqueRows(state.operatorContacts, "operatorContacts", issues);
  const assignmentsByOwner = groupBy(assignments, (row) => row.sourceObjectId);
  const contactsByOwner = groupBy(contactRows, (row) => row.sourceObjectId);
  const fundingVariants = uniqueRows(state.financingRules, "financingRules", issues).map(
    normalizeFunding,
  );
  const geographies = uniqueRows(state.geographies, "geographies", issues).map(normalizeGeography);
  const physicalFiles = uniqueRows(state.fileSources, "fileSources", issues).map(normalizeFile);
  const documentRequirements = uniqueRows(
    state.documentRequirements,
    "documentRequirements",
    issues,
  ).map(normalizeDocument);
  const serviceCategories = uniqueRows(state.serviceCategories, "serviceCategories", issues).map(
    (entry) => ({
      ...rowIdentity(entry),
      label: text(entry.row.label),
    }),
  );
  const relatedRows = Object.entries({
    fundingVariants,
    geographies,
    physicalFiles,
    documentRequirements,
    serviceCategories,
  }).map(([name, rows]) => [name, groupBy(rows, (row) => row.sourceObjectId)]);
  const relationshipKeys = (objectId) =>
    Object.fromEntries(
      relatedRows.map(([name, owners]) => [
        name,
        (owners.get(objectId) ?? []).map((row) => row.key),
      ]),
    );

  const operators = [];
  const projects = [];
  const recruitments = [];
  for (const object of objects) {
    const { values } = object;
    if (object.type === "operator") {
      operators.push(normalizeOperator(object, contactsByOwner.get(object.id) ?? []));
      continue;
    }
    const common = {
      sourceObjectId: object.id,
      originalSource: originalSource(object),
      operatorAssignments: assignmentsFor(object, assignmentsByOwner.get(object.id) ?? []),
      related: relationshipKeys(object.id),
      conditions: businessConditions(values),
      sourceFields: structuredClone(values),
    };
    if (object.type === "project") {
      projects.push({
        ...common,
        name: text(values.name) ?? text(object.label),
        code: text(values.number),
        projectType: text(values.type),
        status: text(values.status),
        documentsUrl: text(values.documents_url),
      });
    } else if (object.type === "recruitment" || object.type === "nabor") {
      const rawStatus = text(values.status);
      recruitments.push({
        ...common,
        sourceType: object.type,
        projectId: id(values.project_id),
        workingName: text(values.external_number) ?? text(object.label),
        identifiers: {
          official: text(values.source_number),
          external: text(values.external_number),
          sequence: values.sequence_number ?? null,
          year: values.year ?? null,
        },
        status: rawStatus === "ZAKONCZONY" ? "ZAMKNIETY" : rawStatus,
        dates: recruitmentDates(values),
        closing: {
          status: text(values.statusZakonczenia) ?? text(values.closed_status),
          reason: text(values.powodStatusu) ?? text(values.status_reason),
          continuous: typeof values.continuous === "boolean" ? values.continuous : null,
        },
        announcementUrl: text(values.urlOgloszenia) ?? text(values.announcement_url),
        documentsUrl: text(values.documents_url),
      });
    } else {
      issues.push({
        code: "UNSUPPORTED_SOURCE_OBJECT",
        collection: "objects",
        sourceObjectId: object.id,
        message: "The workspace contains an unsupported business object type.",
      });
    }
  }
  const recruitmentsByProject = groupBy(recruitments, (recruitment) => recruitment.projectId);
  for (const project of projects) {
    project.recruitmentIds = (recruitmentsByProject.get(project.sourceObjectId) ?? []).map(
      (recruitment) => recruitment.sourceObjectId,
    );
  }
  return {
    source,
    ...operatorGroups(operators),
    projects,
    recruitments,
    assignments,
    contacts: contactRows.map((entry) => ({ ...rowIdentity(entry) })),
    fundingVariants,
    geographies,
    physicalFiles,
    documentRequirements,
    serviceCategories,
    issues,
  };
}
