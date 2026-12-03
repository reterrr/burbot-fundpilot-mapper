import { operationId } from "./planner.mjs";
import { comparableUrl, normalized, supplied, webUrl } from "./support.mjs";

const status = { PLANOWANY: "upcoming", OGLOSZONY: "upcoming", AKTYWNY: "active", ZAMKNIETY: "closed" };
const size = { MICRO: "mikro", SMALL: "male", MEDIUM: "srednie", LARGE: "duze" };
const category = {
  NON_PUBLIC_FINANCE_EMPLOYER: "employer_non_jsfp",
  PUBLIC_FINANCE_EMPLOYER: "employer_jsfp",
  ENTERPRISE: "enterprise",
  B2C: "individual",
  NGO: "ngo",
};
const contribution = { CASH: "monetary", WAGES: "salary" };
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
  return [id];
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

function decimal(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/u.test(value)) {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }
  return null;
}

function fixedRate(rates) {
  const { exact, min, max } = rates;
  const rate = supplied(exact) ? decimal(exact) : (supplied(min) && supplied(max) && decimal(min) === decimal(max)
    ? decimal(min) : null);
  if (rate === null || !Number.isFinite(rate) || rate < 0 || rate > 100) return null;
  return Object.values(rates).every((value) => !supplied(value) || decimal(value) === rate) ? rate : null;
}

export function mapOperation(operation, sourceOperations) {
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
  let fields;
  switch (entityType) {
    case "OPERATOR": {
      const sf = p.sourceFields;
      // The form has only one email and one phone. Conflicting choices are preserved for review.
      const oneContact = (kind) => new Set(p.contacts.filter((c) => c.kind === kind && c.value)
        .map((c) => kind === "EMAIL" ? normalized(c.value) : c.value.replace(/\D/gu, ""))).size <= 1;
      const websites = new Set(p.sources.map((row) => comparableUrl(row.website)).filter(Boolean));
      fields = { name: p.name, website: websites.size === 1 && comparableUrl(p.website) ? p.website : null,
        email: oneContact("EMAIL") ? p.email : null, phone: oneContact("PHONE") ? p.phone : null };
      if (websites.size > 1 || (p.website && !fields.website)) retain("website", "Choose one valid website for the operator.");
      if (!oneContact("EMAIL")) retain("contacts.EMAIL", "Choose one primary email for the single target field.");
      if (!oneContact("PHONE")) retain("contacts.PHONE", "Choose one primary phone for the single target field.");
      for (const contact of p.contacts) {
        if (!["EMAIL", "PHONE"].includes(contact.kind) || !contact.value) {
          retain("contacts", "A contact type or value cannot be represented by the operator form.");
        }
      }
      for (const source of p.sources) unmapped(source.sourceFields, ["name", "website", "phone", "telefon", "email"]);
      if (p.originalSource.url) retain("source_url");
      break;
    }
    case "OPERATOR_PROJECT":
      fields = { name: p.name };
      unmapped(p.sourceFields, ["name", "operator_id"]);
      if (p.originalSource.url) retain("source_url");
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
      fields = {
        program: project?.name, programCode: project?.code,
        officialState: official ? "provided" : null, official, operatorStatus: enumValue(status, sourceStatus),
        startDate, endDate, startAt: startDate && startTime ? startDate + "T" + startTime : null,
        endAt: endDate && endTime ? endDate + "T" + endTime : null,
        closing: endDate && closing.continuous !== true ? "dated" : null,
        announcementUrl: webUrl(announcementUrl) ? announcementUrl : null,
        eligible: p.eligibleEntities, aidConditions: p.fundingConditions, application: p.applicationInstructions,
      };
      if (p.fundingRules && p.fundingRules !== p.fundingConditions) retain("funding_rules");
      if (!fields.aidConditions && p.fundingRules) fields.aidConditions = p.fundingRules;
      if (sourceStatus && !fields.operatorStatus) retain("status");
      if (announcementUrl && !fields.announcementUrl) retain("urlOgloszenia", "The announcement URL is invalid.");
      if (startTime && !startDate) retain("godzinaRozpoczecia");
      if (endTime && !endDate) retain("godzinaZakonczenia");
      const aid = { DE_MINIMIS: "de_minimis", GBER_TRAINING: "gber_training", MIXED: "mixed", OTHER: "other" };
      if (source.sourceFields.aid_basis) {
        fields.aidBasis = enumValue(aid, source.sourceFields.aid_basis);
        if (!fields.aidBasis) retain("aid_basis");
      }
      unmapped(source.sourceFields, ["project_id", "operator_id", "external_number", "source_number", "status",
        "dataRozpoczeciaOd", "godzinaRozpoczecia", "dataZakonczeniaDo", "godzinaZakonczenia",
        "urlOgloszenia", "announcement_url", "eligible_entities", "funding_rules", "funding_conditions",
        "application_instructions", "aid_basis"]);
      for (const issue of dates.issues) retain(issue.field, issue.message);
      break;
    }
    case "FUNDING_VARIANT": {
      const companySize = enumValue(size, p.companySize);
      const applicant = companySize ? "enterprise" :
        enumValue(category, p.applicantCategory ?? p.companySize);
      if (!applicant || (p.applicantCategory && enumValue(category, p.applicantCategory) !== applicant)) {
        reject("APPLICANT_CATEGORY_UNSUPPORTED", "company_size",
          "The source category has no equivalent confirmed FundPilot option.");
      }
      const rate = fixedRate(p.subsidyPercent);
      if (rate === null) reject("FUNDING_RATE_UNREPRESENTABLE", "refund_percent",
        "FundPilot's single subsidy level requires an explicitly fixed source rate.");
      const form = enumValue(contribution, p.ownContribution.form);
      if (!form && supplied(p.ownContribution.form) && p.ownContribution.form !== "UNSPECIFIED") {
        reject("CONTRIBUTION_UNSUPPORTED", "own_contribution_form", "The contribution form has no verified target option.");
      }
      fields = { applicant, companySize, service: p.serviceCategory?.label, rate, contribution: form,
        companyCap: decimal(p.capsPln.perCompany), personCap: decimal(p.capsPln.perPerson), notes: p.notes };
      for (const [field, value] of [["companyCap", p.capsPln.perCompany], ["personCap", p.capsPln.perPerson]]) {
        if (supplied(value) && (fields[field] === null || fields[field] < 0)) {
          reject("INVALID_MONETARY_LIMIT", field, "The recorded cap must be a nonnegative amount in PLN.");
        }
      }
      unmapped(p.sourceFields, ["id", "objectId", "importKey", "variant_no", "company_size", "service_category_id",
        "applicant_category", "refund_percent", "refund_percent_min", "refund_percent_avg", "refund_percent_max",
        "refund_percent_base", "refund_percent_standard", "own_contribution_form", "max_amount_pln",
        "max_per_person_pln", "notes"]);
      if (p.sourceFields.service_category_id && !fields.service) {
        reject("SERVICE_CATEGORY_UNAVAILABLE", "service", "The referenced service label is missing.");
      }
      break;
    }
    case "GEOGRAPHY": {
      const patterns = { WOJEWODZTWO: /^\d{2}$/u, POWIAT: /^\d{4}$/u,
        MIASTO_NA_PRAWACH_POWIATU: /^\d{4}$/u, GMINA: /^\d{6}[123]$/u, PODREGION: /^PL[A-Z0-9]{3}$/u };
      const code = p.terytCode || p.nutsCode;
      if (!p.name || !enumValue(patterns, p.type)?.test(code) ||
          (p.type === "PODREGION" ? p.terytCode || !p.nutsCode : p.nutsCode || !p.terytCode)) {
        reject("GEOGRAPHY_IDENTITY_UNSUPPORTED", "terytCode/nutsCode", "Supply the canonical geographic name and code.");
      }
      const condition = operation.dependencies.map((id) => sourceOperations.get(id))
        .find((op) => op?.entityType === "RECRUITMENT_CONDITIONS");
      const round = sourceOperations.get(condition?.dependencies[0]);
      const assigned = round?.payload.operatorAssignments
        .find((a) => a.operatorId === p.operatorId)?.canonicalOperatorId;
      if (!assigned || assigned !== round?.payload.mainOperatorId) {
        reject("GEOGRAPHY_SCOPE_UNSUPPORTED", "operator", "The recorded form supports the recruitment's primary operator scope.");
      }
      fields = { name: p.name, code, role: p.role };
      break;
    }
    case "PHYSICAL_FILE": {
      fields = { purpose: enumValue(purpose, p.purpose), hasFields: p.hasFields };
      if (p.purpose && !fields.purpose) reject("FILE_PURPOSE_UNSUPPORTED", "purpose", "Review the file classification.");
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
        reject("DOCUMENT_MULTI_SOURCE_UNSUPPORTED", "source_files", "The recorded target field accepts one source file.");
      }
      if (docMeta) {
        if (fields.mode === "without_operator_template") unmapped(docMeta, ["display_name", "intended_use",
          "client_requirement", "signature_requirement", "condition", "delivery_stage", "responsibility",
          "required_evidence", "source_url", "source_description"]);
      }
      break;
    }
    default:
      reject("UNSUPPORTED_OPERATION", "entityType", "No confirmed FundPilot mapping exists.");
  }
  return { fields: present(fields ?? {}), blocking, unsupported };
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
      return [operation.entityType, operation.sourceObjectId, fields.code, fields.role];
    case "FUNDING_VARIANT":
      return [operation.entityType, operation.sourceObjectId, fields];
    default:
      return null;
  }
}
