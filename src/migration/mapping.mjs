import { operationId } from "./planner.mjs";
import { comparableUrl, normalized, supplied, webUrl } from "./support.mjs";
import { decimal, mapFundingVariant } from "./funding-mapping.mjs";
import { geographicIdentity } from "./geography-mapping.mjs";

const status = { PLANOWANY: "upcoming", OGLOSZONY: "upcoming", AKTYWNY: "active", ZAMKNIETY: "closed" };
const requirements = { REQUIRED: "required", CONDITIONAL: "conditional", INFORMATIONAL: "informational" };
const signatures = { NOT_REQUIRED: "not_required", REQUIRED_FILE: "required_file", EXTERNAL_OPERATOR: "external_operator" };
const responsibility = { CLIENT: "client", FUNDPILOT: "fundpilot", SHARED: "shared" };
const purpose = {
  "Formularz do uzupełnienia": "form", "Regulamin": "regulations",
  "Instrukcja": "instructions", "Inny dokument": "other",
};

function present(record) {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => supplied(value)));
}

function enumValue(choices, key) {
  return Object.hasOwn(choices, key) ? choices[key] : undefined;
}

export function aliasesFor(operation) {
  const { id, entityType, payload: p } = operation;
  if (entityType === "OPERATOR") return [...new Set([id,
    ...p.sourceObjectIds.map((key) => operationId(entityType, key))])].sort();
  if (entityType === "OPERATOR_PROJECT") return [...new Set([id, ...p.scopedOperatorAssignments
    .filter((a) => a.operatorId).map((a) => operationId(entityType, operation.sourceObjectId, a.operatorId))])].sort();
  return [...new Set([id, ...(p.equivalentRowKeys ?? []).map((key) => operationId(entityType, key))])];
}

export function valuesDiffer(wanted, actual) {
  return Object.keys(wanted).filter((key) => {
    const value = wanted[key];
    const other = actual?.[key];
    if (["website", "sourceUrl", "announcementUrl", "verificationUrl"].includes(key)) {
      return comparableUrl(value) !== comparableUrl(other);
    }
    if (key === "phone") return String(value).replace(/\D/gu, "") !== String(other ?? "").replace(/\D/gu, "");
    if (key === "email") return normalized(value) !== normalized(other);
    if (typeof value === "boolean") return String(value) !== String(other ?? "");
    if (typeof value === "number") return !supplied(other) || decimal(other) !== value;
    if (["startAt", "endAt"].includes(key)) {
      return String(value).replace(/(T\d{2}:\d{2}):00$/u, "$1") !==
        String(other ?? "").replace(/(T\d{2}:\d{2}):00$/u, "$1");
    }
    return String(value).replace(/\r\n/gu, "\n").trim() !== String(other ?? "").replace(/\r\n/gu, "\n").trim();
  });
}

function primaryContact(operator, kind) {
  const values = operator.sources.flatMap(({ contacts }) => contacts.filter((contact) => contact.kind === kind)
    .map(({ value }) => value)).filter(Boolean);
  const valid = kind === "EMAIL" ? (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value) :
    (value) => /^\+?[\d(). -]+$/u.test(value) && /^\d{6,15}$/u.test(value.replace(/\D/gu, ""));
  return { chosen: values.find(valid), values: [...new Set(values.map((value) =>
    kind === "EMAIL" ? normalized(value) : value.replace(/\D/gu, "")))] };
}

export function mapOperation(operation, sourceOperations, { fundingRatePolicy = "strict" } = {}) {
  const { entityType, payload: p } = operation;
  const unsupported = [];
  const blocking = [];
  const retain = (field, message = "The recorded FundPilot form has no confirmed field for this value.") =>
    unsupported.push({ code: "UNSUPPORTED_TARGET_FIELD", field, message });
  const reject = (code, field, message) => blocking.push({ code, field, message });
  if (operation.validationWarnings.some(({ code }) => code === "PROJECT_PLACEMENT_REVIEW")) {
    reject("PROJECT_PLACEMENT_AMBIGUOUS", "operator", "Confirm which operator-specific project owns this detail before writing it.");
  }
  const unmapped = (raw, fields) => {
    for (const [field, value] of Object.entries(raw ?? {})) {
      if (supplied(value) && !fields.includes(field)) retain(field);
    }
  };
  const docMeta = p.sourceFields?.portableMetadata;
  const optional = [];
  let fields, conversion, skipped;
  for (const warning of operation.validationWarnings) {
    if (warning.optional || ["INVALID_EVIDENCE", "DOCUMENT_EVIDENCE_FILE_UNAVAILABLE"].includes(warning.code) ||
        /^(?:evidence|source_references)\./u.test(warning.field ?? "")) unsupported.push(warning);
  }
  switch (entityType) {
    case "OPERATOR": {
      const email = primaryContact(p, "EMAIL"), phone = primaryContact(p, "PHONE");
      const sites = p.sources.map(({ website }) => website).filter((value) =>
        webUrl(value) && !p.rejectedWebsites?.includes(value));
      const websites = new Map(sites.map((value) => [comparableUrl(value), value]));
      fields = { name: p.name, website: websites.size === 1 ? sites[0] : undefined, email: email.chosen, phone: phone.chosen };
      if (p.rejectedWebsites?.length) retain("website", "Adres strony programu zachowano w źródle. Potwierdź witrynę operatora, jeśli jest potrzebna.");
      if (websites.size > 1 || p.website && !sites.length && !p.rejectedWebsites?.length) {
        retain("website", "Brak jednego potwierdzonego adresu witryny operatora.");
      }
      for (const [kind, { values, chosen }] of [["EMAIL", email], ["PHONE", phone]]) {
        if (values.length > 1 || values.length && !chosen) retain("contacts." + kind, "Pole docelowe przyjmuje jeden poprawny kontakt. Zachowano wszystkie wartości źródłowe.");
      }
      for (const contact of p.contacts) {
        if (!["EMAIL", "PHONE"].includes(contact.kind) || !contact.value) retain("contacts");
      }
      for (const source of p.sources) unmapped(source.sourceFields, ["name", "website", "phone", "telefon", "email"]);
      if (p.sources.some(({ originalSource }) => originalSource.url)) retain("source_url");
      conversion = { rule: "OPERATOR_PRIMARY_CONTACTS" };
      break;
    }
    case "OPERATOR_PROJECT":
      fields = { name: p.name };
      unmapped(p.sourceFields, ["name", "operator_id", "eligible_entities", "funding_rules",
        "funding_conditions", "application_instructions", "funding_verified_at", "funding_verification_url"]);
      if (p.originalSource.url) retain("source_url");
      if (p.operatorAssignments.some((a) => a.assignmentType === "DODATKOWY")) retain("operators.DODATKOWY",
        "Projekt w FundPilot należy do operatora głównego. Dodatkowe przypisania zachowano w źródle.");
      conversion = { rule: "PROJECT_MAIN_OPERATOR" };
      break;
    case "SHARED_PROJECT_RELATIONSHIP":
      fields = { name: p.name, code: p.projectCode };
      break;
    case "RECRUITMENT":
      fields = { name: p.workingName, official: p.identifiers.official };
      if (p.operatorAssignments.some((a) => a.assignmentType === "DODATKOWY")) retain("operators.DODATKOWY");
      if (p.originalSource.url) retain("source_url");
      break;
    case "RECRUITMENT_CONDITIONS": {
      const source = sourceOperations.get(operation.dependencies[0])?.payload;
      const { dates, status: sourceStatus, closing, announcementUrl } = source;
      const { startDate, endDate, startTime, endTime } = dates.exact;
      const project = sourceOperations.get(source.operatorProjectOperationId)?.payload;
      const official = source.identifiers.official;
      const conditionText = (key, field) => {
        if (typeof p[key] === "string") return p[key].trim() || null;
        if (supplied(p[key])) retain(field, "Źródło nie zawiera tekstu dla tego pola formularza.");
        return null;
      };
      const fundingRules = conditionText("fundingRules", "funding_rules");
      const fundingConditions = conditionText("fundingConditions", "funding_conditions");
      fields = {
        program: project?.name, programCode: project?.code,
        officialState: official ? "provided" : null, official, operatorStatus: enumValue(status, sourceStatus),
        startDate, endDate, startAt: startDate && startTime ? startDate + "T" + startTime : null,
        endAt: endDate && endTime ? endDate + "T" + endTime : null,
        closing: endDate ? "dated" : closing.continuous === true ? "no_deadline" : null,
        announcementUrl: webUrl(announcementUrl) ? announcementUrl : null,
        eligible: conditionText("eligibleEntities", "eligible_entities"), aidConditions: fundingConditions,
        application: conditionText("applicationInstructions", "application_instructions"),
      };
      if (fundingRules && (!fields.aidConditions ||
          p.conditionOrigins?.fundingRules?.kind === "RECRUITMENT" && p.conditionOrigins?.fundingConditions?.kind === "PROJECT")) {
        fields.aidConditions = fundingRules;
      }
      if (fundingRules && fundingRules !== fields.aidConditions) retain("funding_rules");
      if (fundingConditions && fundingConditions !== fields.aidConditions) retain("funding_conditions");
      if (sourceStatus && !fields.operatorStatus) retain("status");
      if (announcementUrl && !fields.announcementUrl) retain("urlOgloszenia", "The announcement URL is invalid.");
      if (startTime && !startDate) retain("godzinaRozpoczecia");
      if (endTime && !endDate) retain("godzinaZakonczenia");
      if (closing.continuous === true && endDate) retain("continuous",
        "Źródło podaje datę zakończenia i tryb ciągły. Dokładna data ma pierwszeństwo w formularzu.");
      const aid = { DE_MINIMIS: "de_minimis", GBER_TRAINING: "gber_training", MIXED: "mixed", OTHER: "other" };
      const aidBasis = p.aidBasis ?? source.sourceFields.aid_basis;
      if (aidBasis) {
        fields.aidBasis = enumValue(aid, aidBasis);
        if (!fields.aidBasis) retain("aid_basis");
      }
      unmapped(source.sourceFields, ["project_id", "operator_id", "external_number", "source_number", "status",
        "dataRozpoczeciaOd", "godzinaRozpoczecia", "dataZakonczeniaDo", "godzinaZakonczenia",
        "urlOgloszenia", "announcement_url", "eligible_entities", "funding_rules", "funding_conditions",
        "application_instructions", "aid_basis", "continuous", "funding_verified_at", "funding_verification_url"]);
      if (p.fundingVerifiedAt) retain("funding_verified_at");
      if (p.fundingVerificationUrl) retain("funding_verification_url");
      for (const issue of dates.issues) retain(issue.field, issue.message);
      optional.push("program", "programCode", "startAt", "endAt", "announcementUrl", "aidBasis",
        "eligible", "aidConditions", "application");
      conversion = { rule: "EXPLICIT_RECRUITMENT_CONDITIONS", fieldOrigins: p.conditionOrigins };
      break;
    }
    case "FUNDING_VARIANT": {
      ({ fields, conversion } = mapFundingVariant(p, { retain, reject, unmapped }, { fundingRatePolicy }));
      optional.push("notes");
      break;
    }
    case "GEOGRAPHY": {
      const direct = operation.dependencies.map((id) => sourceOperations.get(id));
      const conditions = direct.find((op) => op?.entityType === "RECRUITMENT_CONDITIONS");
      const round = direct.find((op) => op?.entityType === "RECRUITMENT") ?? sourceOperations.get(conditions?.dependencies[0]);
      const assigned = round?.payload.operatorAssignments
        .find((a) => a.operatorId === p.operatorId)?.canonicalOperatorId;
      const verifiedScope = p.mainScope ?? (round && (p.operatorId ? assigned && assigned === round.payload.mainOperatorId :
        round.payload.operatorAssignments.length === 1));
      if (!verifiedScope) {
        retain("operator", "Warunek geograficzny jest poza potwierdzonym zakresem operatora głównego naboru.");
        conversion = { rule: "GEOGRAPHY_SCOPE_RETAINED" };
        skipped = true;
        break;
      }
      const identity = geographicIdentity(p);
      if (!identity) {
        retain(p.nutsCode ? "nutsCode" : "terytCode",
          "Brak potwierdzonego odpowiednika TERYT dla tego obszaru. Zachowano warunek źródłowy.");
        conversion = { rule: "GEOGRAPHY_IDENTITY_RETAINED" };
        skipped = true;
        break;
      }
      fields = { name: identity.name, code: identity.code, role: p.role };
      conversion = { rule: identity.rule, reference: identity.reference, sourceNuts: p.nutsCode };
      if (p.nutsCode) retain("nutsCode", "Kod NUTS zachowano w źródle. FundPilot potwierdza nazwę i TERYT.");
      break;
    }
    case "PHYSICAL_FILE": {
      fields = { purpose: enumValue(purpose, p.purpose), hasFields: p.hasFields };
      if (p.unplaced) reject("RECRUITMENT_PLACEMENT_UNCONFIRMED", "objectId", "Plik zachowano do ustalenia jego przypisania do naboru.");
      if (p.purpose && !fields.purpose) retain("purpose", "Oryginalną klasyfikację pliku zachowano w raporcie.");
      optional.push("purpose", "hasFields");
      if (docMeta) unmapped(docMeta, ["purpose", "has_fields", "display_name", "client_requirement",
        "signature_requirement", "intended_use", "condition", "source_url", "source_description",
        "delivery_stage", "responsibility", "required_evidence"]);
      if (p.sourcePageUrl) retain("source_page");
      break;
    }
    case "DOCUMENT_REQUIREMENT": {
      fields = {
        label: p.label, purpose: p.purpose, requirement: enumValue(requirements, p.requirement),
        mode: p.fulfillmentMode === "WITHOUT_OPERATOR_TEMPLATE" ? "without_operator_template" : "operator_template",
        signature: enumValue(signatures, p.signatureRequirement), condition: p.condition, stage: p.deliveryStage,
        responsibility: enumValue(responsibility, p.responsibility), evidence: p.requiredEvidence,
        sourceUrl: webUrl(p.sourceUrl) ? p.sourceUrl : null, description: p.sourceDescription, version: p.versionLabel,
      };
      if (!fields.requirement) reject("REQUIREMENT_UNSUPPORTED", "client_requirement", "Review the requirement classification.");
      if (p.signatureRequirement !== "UNKNOWN" && !fields.signature) retain("signature_requirement");
      if (p.responsibility && !fields.responsibility) retain("responsibility");
      if (p.sourceUrl && !fields.sourceUrl) retain("source_url");
      if (p.sourceFileSourceIds.length > 1) {
        retain("source_files", "FundPilot udostępnia jedno pole źródła. Pozostałe odsyłacze zachowano w raporcie.");
      }
      if (docMeta) {
        if (fields.mode === "without_operator_template") unmapped(docMeta, ["display_name", "intended_use",
          "client_requirement", "signature_requirement", "condition", "delivery_stage", "responsibility",
          "required_evidence", "source_url", "source_description"]);
      }
      optional.push("purpose", "stage", "responsibility", "evidence", "sourceUrl", "description", "version", "sourceFile");
      if (p.requirement !== "CONDITIONAL") optional.push("condition");
      if (p.signatureRequirement !== "REQUIRED_FILE" && p.signatureRequirement !== "EXTERNAL_OPERATOR") optional.push("signature");
      break;
    }
    default:
      reject("UNSUPPORTED_OPERATION", "entityType", "No confirmed FundPilot mapping exists.");
  }
  return { fields: present(fields ?? {}), blocking, unsupported, optional, skipped: Boolean(skipped),
    conversion: conversion ?? { rule: "DIRECT_FIELDS" } };
}

export function scopedDuplicateKey(operation, fields) {
  switch (operation.entityType) {
    case "OPERATOR_PROJECT":
      return [operation.entityType, operation.requiredData.operatorOperationId, normalized(fields.name)];
    case "RECRUITMENT":
      return [operation.entityType, operation.requiredData.operatorProjectOperationId,
        normalized(fields.official || fields.name)];
    case "DOCUMENT_REQUIREMENT":
      return [operation.entityType, operation.sourceObjectId, normalized(fields.label), fields.mode];
    case "GEOGRAPHY":
      return fields.code ? [operation.entityType, operation.sourceObjectId, fields.code, fields.role] : null;
    case "FUNDING_VARIANT":
      return [operation.entityType, operation.sourceObjectId, fields];
    default:
      return null;
  }
}
