import { valuesDiffer } from "../migration/mapping.mjs";
import { geographicName } from "../migration/geography-mapping.mjs";
import { fingerprint, MigrationError, normalized, supplied } from "../migration/support.mjs";
import { ambiguous, found, missing } from "./identities.mjs";
import { PATH, button, labeled, link, navigate, numericId, populate, readControls, selectOptions,
  settled, textControl, until, visible } from "./page.mjs";

const conditionsControls = {
  programId: (s) => labeled(s, "Istniejący program"),
  officialState: (s) => labeled(s, "Numer oficjalny"),
  official: (s) => textControl(s, "Oficjalny identyfikator"),
  program: (s) => textControl(s, "Program lub projekt"),
  programCode: (s) => textControl(s, "Kod programu (opcjonalnie)"),
  operatorStatus: (s) => labeled(s, "Status u operatora"),
  startDate: (s) => labeled(s, "Data rozpoczęcia naboru"),
  endDate: (s) => labeled(s, "Data zakończenia naboru"),
  startAt: (s) => labeled(s, /^Dokładny początek z godziną/iu),
  endAt: (s) => labeled(s, /^Dokładna godzina operatora/iu),
  closing: (s) => labeled(s, "Sposób zakończenia naboru"),
  announcementUrl: (s) => textControl(s, /^Adres oficjalnego/iu),
  aidBasis: (s) => labeled(s, "Podstawa pomocy"),
  eligible: (s) => textControl(s, "Kwalifikujące się podmioty"),
  aidConditions: (s) => textControl(s, /^Warunki pomocy i/iu),
  application: (s) => textControl(s, "Instrukcja składania wniosku"),
};

const variantControls = {
  service: (group) => labeled(group, "Rodzaj usługi"),
  applicant: (group) => labeled(group, "Kategoria wnioskodawcy"),
  companySize: (group) => labeled(group, "Wielkość podmiotu"),
  rate: (group) => labeled(group, /^Poziom dofinansowania/iu),
  contribution: (group) => labeled(group, /^Wkład własny/iu),
  companyCap: (group) => labeled(group, /^Limit kwotowy/iu),
  personCap: (group) => labeled(group, /^Limit na osobę/iu),
  notes: (group) => group.getByPlaceholder("Notatka, np. warunek stawki", { exact: true }),
};

const documentFields = {
  label: "label", purpose: "purpose", requirement: "requirement", mode: "mode",
  signature: "signature", sourceUrl: "source", originalFile: "original", version: "version",
  sourceFile: "source-file", description: "source-description",
};
const groupName = /^Wariant \d+$/u;
const applicantLabels = {
  individual: ["osoba fizyczna", "osoby fizyczne"],
  ngo: ["organizacja pozarządowa", "organizacje pozarządowe"],
};
function applicantKey(option) {
  return Object.entries(applicantLabels).find(([, labels]) => labels.includes(normalized(option.label)))?.[0]
    ?? option.value;
}
const geographyLabel = { OBEJMUJE: "Obszar kwalifikowalności", WYKLUCZA: "Wykluczone obszary" };

function optionalLoss(request, field) {
  if (!request.runtimeLosses?.some((loss) => loss.field === field)) request.runtimeLosses?.push({
    code: "OPTIONAL_TARGET_CONTROL_UNAVAILABLE", field,
    message: "Pole opcjonalne nie przyjmuje tej wartości w aktualnym formularzu. Zachowano oryginał w raporcie.",
  });
}

async function availableFields(scope, controls, fields, request, report = true) {
  const selected = { ...fields };
  for (const field of request.optional ?? []) {
    if (!supplied(fields[field]) || !Object.hasOwn(controls, field)) continue;
    const control = controls[field](scope).filter({ visible: true });
    let supported = false;
    if (await control.count() === 1) {
      supported = await control.evaluate((element, value) => {
        if (element.value === value) return true;
        if (element.disabled || element.readOnly) return false;
        if (element.tagName === "SELECT") return [...element.options].some((option) =>
          option.value === value && !option.disabled && !option.closest("optgroup")?.disabled);
        if (element.type === "datetime-local") {
          const probe = element.cloneNode();
          probe.value = value;
          return !!probe.value && probe.validity.valid;
        }
        return element.maxLength == null || element.maxLength < 0 || value.length <= element.maxLength;
      }, String(fields[field]));
    }
    if (supported) continue;
    delete selected[field];
    if (report) optionalLoss(request, field);
  }
  return selected;
}

function usableSavedFields(payload, values, request) {
  const fields = { ...payload };
  for (const key of request.optional ?? []) if (Object.hasOwn(fields, key) && !Object.hasOwn(values, key)) delete fields[key];
  return fields;
}

function recordOmitted(proposal, selected, request) {
  for (const field of Object.keys(proposal)) if (!Object.hasOwn(selected, field)) {
    optionalLoss(request, field);
    delete request.payload[field];
  }
}

function docsControls(round, index) {
  return {
    ...Object.fromEntries(Object.entries(documentFields).map(([field, id]) => [field,
      (s) => s.locator("#doc-" + id + "-" + round + "-" + index)])),
    condition: (scope) => textControl(scope, "Kiedy dokument jest wymagany"),
    stage: (scope) => textControl(scope, "Etap dostarczenia"),
    responsibility: (scope) => labeled(scope, "Odpowiedzialność"),
    evidence: (scope) => textControl(scope, "Oczekiwany dokument lub dowód"),
  };
}

function documentScope(label) {
  // Scope fields whose IDs weren't captured in Codegen to the owning document.
  return label.locator('xpath=ancestor::*[self::fieldset or self::article or @role="group" or @data-document-row][1]');
}

function selectionKey(request, origin, suffix, values) {
  const parent = request.context.round ?? request.context.owner;
  return { id: "ui:" + suffix + ":" + fingerprint(values), url: new URL(parent.url, origin).href,
    scope: parent.id, operatorId: parent.operatorId, project: parent.project };
}

async function conditions(page, request, origin) {
  const { round } = request.context;
  if (!round || !numericId(round.id)) throw new MigrationError("ROUND_SCOPE_UNAVAILABLE", "Resolve the FundPilot recruitment first.");
  await navigate(page, PATH.conditions(round.id), origin);
  await conditionsControls.programId(page).waitFor();
}

function draftSave(page) {
  return button(page, "Zapisz szkic").filter({ visible: true });
}

async function checkDraft(page, request) {
  const parent = request.context.round ?? request.context.owner;
  const closed = page.locator('[data-workflow-status="published"], [data-workflow-status="completed"]');
  if (parent?.owned !== true || await visible(closed) || await draftSave(page).count() !== 1) {
    throw new MigrationError("DRAFT_REQUIRED", "The operation needs a draft saved by this migration and the FundPilot draft save action.");
  }
}

async function openDocuments(page, request, origin) {
  const round = request.context.round;
  if (round) {
    await conditions(page, request, origin);
    await link(page, "Dokumenty").click();
  } else if (request.context.project?.url && request.context.project.id === request.context.owner?.id) {
    await navigate(page, request.context.project.url, origin);
    const selected = labeled(page, "Projekt operatora");
    await selected.waitFor();
    if (await selected.inputValue() !== request.context.project.id) {
      throw new MigrationError("FILE_SCOPE_UNCONFIRMED", "The selected library project could not be verified.");
    }
  } else {
    throw new MigrationError("DOCUMENT_SCOPE_UNSUPPORTED", "The recorded document forms need a recruitment or operator document project.");
  }
  await settled(page);
  const section = page.getByRole("region", { name: "Dokumenty", exact: true }).filter({ visible: true });
  const result = await section.count() === 1 ? section : page;
  const filter = labeled(result, "Pokaż").filter({ visible: true });
  if (await filter.count() === 1 && await filter.inputValue() !== "all") {
    await filter.selectOption("all");
  }
  const search = result.getByRole("searchbox", { name: "Szukaj pliku", exact: true }).filter({ visible: true });
  if (await search.count() === 1 && await search.inputValue()) await search.fill("");
  await settled(page);
  // A file search or a document editor confirms that the document view loaded.
  const fileInput = fileChooser(result);
  await search.or(button(result, "Dodaj dokument")).or(fileInput).first().waitFor();
  return result;
}

async function listDocuments(page, scope, round) {
  const labels = scope.locator('[id^="doc-label-' + round + '-"]');
  const docs = [];
  for (const label of await labels.all()) {
    const id = (await label.getAttribute("id")).split("-").at(-1);
    if (!/^\d+$/u.test(id)) throw new MigrationError("UNRECOGNIZED_DOCUMENT", "The document editor row could not be identified.");
    const controls = docsControls(round, id);
    const values = await readControls(page, Object.fromEntries(
      Object.keys(documentFields).map((field) => [field, controls[field]]),
    ));
    Object.assign(values, await readControls(documentScope(label), Object.fromEntries(
      ["condition", "stage", "responsibility", "evidence"].map((field) => [field, controls[field]]),
    )));
    if (!Object.hasOwn(values, "label")) throw new MigrationError("UNRECOGNIZED_DOCUMENT", "A document row is still loading.");
    docs.push({ id, label, values });
  }
  return docs;
}

async function variants(scope) {
  const result = [];
  for (const group of await scope.getByRole("group", { name: groupName }).all()) {
    const values = await readControls(group, variantControls);
    if (supplied(values.service)) {
      const match = (await selectOptions(variantControls.service(group))).find((o) => o.value === values.service);
      if (match) values.service = match.label;
    }
    if (supplied(values.applicant)) {
      const match = (await selectOptions(variantControls.applicant(group)))
        .find((o) => o.value === values.applicant);
      if (match) values.applicant = applicantKey(match);
    }
    result.push(values);
  }
  return result;
}

function chipMatches(text, fields) {
  const match = String(text).match(/^\s*(.+?)\s*\(([^()]+)\)\s*$/u);
  return match && match[2].trim() === fields.code && geographicName(match[1]) === geographicName(fields.name);
}

async function selectedGeography(input, fields) {
  const names = await input.evaluate((element) => {
    // Chip delete controls and explicit selected chips are separate from autocomplete suggestions.
    for (let group = element.parentElement; group; group = group.parentElement) {
      if (group.querySelectorAll('input[aria-label*="obszar" i], input[placeholder*="obszar" i]').length > 1 ||
          group.querySelectorAll('input[type="text"], input:not([type])').length > 1) break;
      const chips = [...group.querySelectorAll('[data-teryt], button[aria-label^="Usuń"]')]
        .filter((node) => !node.closest('[role="listbox"]') && node.getClientRects().length);
      if (chips.length) return chips.map((node) => node.dataset.teryt
        ? (node.dataset.name ?? node.textContent) + " (" + node.dataset.teryt + ")"
        : (node.getAttribute("aria-label") ?? "").replace(/^Usuń(?: obszar)?\s+/iu, ""));
    }
    return [];
  });
  return names.some((name) => chipMatches(name, fields));
}

function fileChooser(scope) {
  return scope.getByRole("button", { name: "Wybierz pliki operatora", exact: true })
    .or(scope.locator('input[type="file"]'));
}

async function targetFiles(scope, owner) {
  const candidates = new Map();
  const selectors = scope.locator('select[id^="doc-original-"], select[id^="doc-source-file-"]')
    .or(labeled(scope, "Źródło wymagania"));
  for (const selector of await selectors.all()) {
    for (const option of await selectOptions(selector)) {
      if (numericId(option.value) && !option.disabled && option.label) {
        candidates.set(option.value, { id: option.value, name: option.label });
      }
    }
  }
  const files = scope.locator("[data-file-id], a[href*='/files/'], a[href*='fileId=']");
  for (const file of await files.all()) {
    let identity = numericId(await file.getAttribute("data-file-id"));
    if (!identity) {
      const href = await file.getAttribute("href");
      if (href) {
        const url = new URL(href, owner.url);
        if (url.origin === new URL(owner.url).origin) {
          identity = numericId(url.searchParams.get("fileId") ??
            url.pathname.match(/\/files\/(\d+)(?:\/|$)/u)?.[1]);
        }
      }
    }
    const name = await file.getAttribute("data-file-name") ?? (await file.textContent())?.trim();
    if (identity && name) candidates.set(identity, { id: identity, name, sha256: await file.getAttribute("data-sha256") });
  }
  const search = scope.getByRole("searchbox", { name: "Szukaj pliku", exact: true });
  const empty = scope.getByText(/^(?:Brak (?:plików|dokumentów)|Nie znaleziono plików)[.!]?$/iu);
  if (!candidates.size && await visible(empty) === 0 && await selectors.count() === 0) {
    throw new MigrationError("FILE_LIST_UNCONFIRMED", "The file view did not expose a complete list or an explicit empty state.");
  }
  if (await visible(search) && await search.inputValue() ||
      await visible(button(scope, /^(?:Następna|Dalej|Next)(?: strona)?$/iu))) {
    throw new MigrationError("FILE_LIST_UNCONFIRMED", "The file view is filtered or its pagination needs review.");
  }
  return [...candidates.values()].map((record) => ({ ...record, scope: owner.id, url: owner.url }));
}

export async function inspectDetail(page, request, entry, origin) {
  const { operation, payload, context, asset } = request;
  switch (operation.entityType) {
    case "RECRUITMENT_CONDITIONS": {
      await conditions(page, request, origin);
      const fields = { ...await availableFields(page, conditionsControls, payload, request, false), programId: context.project.id };
      const actual = await readControls(page, conditionsControls);
      const diff = valuesDiffer(fields, actual);
      const target = { ...context.round, scope: context.round.id };
      if (!diff.length) {
        recordOmitted(payload, fields, request);
        return found(target);
      }
      // A conditions form belongs to the round already. Fill missing/default fields only on owned drafts.
      if (entry?.lastAppliedFingerprint || diff.some((field) =>
        supplied(actual[field]) && actual[field] !== "unknown" &&
          !["program", "official", "programId"].includes(field))) {
        recordOmitted(payload, fields, request);
        return found(target, diff);
      }
      return missing({ canWrite: context.round.owned === true, reason: "EXISTING_CONDITIONS_REVIEW" });
    }
    case "FUNDING_VARIANT": {
      await conditions(page, request, origin);
      const rows = await variants(page);
      const exact = rows.filter((row) => !valuesDiffer(usableSavedFields(payload, row, request), row).length);
      const target = selectionKey(request, origin, "funding", payload);
      if (exact.length === 1) {
        recordOmitted(payload, usableSavedFields(payload, exact[0], request), request);
        return found(selectionKey(request, origin, "funding", request.payload));
      }
      if (exact.length > 1) return ambiguous([target], "Several saved variants match these terms in the same recruitment.");
      if (entry?.target) return found(target, ["variant"]);
      return missing();
    }
    case "GEOGRAPHY": {
      await conditions(page, request, origin);
      const input = textControl(page, geographyLabel[payload.role]);
      await input.waitFor();
      if (await selectedGeography(input, payload)) {
        return found(selectionKey(request, origin, "geography", [payload.role, payload.code]));
      }
      const count = await geographyOptions(page, input, payload).then((options) => options.length)
        .finally(() => input.fill(""));
      return count === 1 ? missing() : missing({ canWrite: false, reason: "GEOGRAPHY_OPTION_UNCONFIRMED",
        problem: { code: "GEOGRAPHY_OPTION_UNCONFIRMED",
          message: "Autouzupełnianie FundPilot nie potwierdziło jednej opcji o tej nazwie i kodzie TERYT." } });
    }
    case "PHYSICAL_FILE": {
      const scope = await openDocuments(page, request, origin);
      const files = await targetFiles(scope, context.owner);
      const exact = files.filter(({ name }) => normalized(name) === normalized(asset.name));
      const possible = files.filter(({ name }) => normalized(name) === normalized(operation.payload.name));
      if (exact.length === 1 && (exact[0].sha256?.toLowerCase() === asset.sha256 ||
          request.verifiedFileIds?.includes(exact[0].id) ||
          entry?.fileArtifact?.sha256 === asset.sha256 && (entry.target?.id === exact[0].id || entry.pending))) {
        // A digest-derived filename corroborates a scoped write checkpoint.
        const unsupported = Object.keys(payload).map((field) => ({ code: "UPLOAD_METADATA_NOT_READABLE",
          field, message: "Verify the persisted upload classification in FundPilot." }));
        return found(exact[0], [], { unsupported });
      }
      if (exact.length || possible.length) return ambiguous([...new Set([...exact, ...possible])],
        "Review the existing file identity. Its name alone cannot confirm the content digest.");
      if (entry?.target && files.some((file) => file.id === entry.target.id)) {
        return found(files.find((file) => file.id === entry.target.id), ["sha256"]);
      }
      return missing({ canWrite: await visible(button(scope, "Wyślij kolejkę")) === 1 ||
        await fileChooser(scope).count() === 1, reason: "UPLOAD_CONTROLS_UNAVAILABLE" });
    }
    case "DOCUMENT_REQUIREMENT": {
      if (!context.round) return missing({ canWrite: false, reason: "DOCUMENT_SCOPE_UNSUPPORTED" });
      const scope = await openDocuments(page, request, origin);
      const rows = await listDocuments(page, scope, context.round.id);
      const sameName = rows.filter((r) => normalized(r.values.label) === normalized(payload.label));
      const exact = [];
      for (const row of sameName) {
        const controls = docsControls(context.round.id, row.id);
        const unscoped = Object.fromEntries(Object.keys(documentFields).map((field) => [field, controls[field]]));
        const main = await availableFields(page, unscoped, payload, request, false);
        const scoped = Object.fromEntries(["condition", "stage", "responsibility", "evidence"].map((key) => [key, controls[key]]));
        const fields = await availableFields(documentScope(row.label), scoped, main, request, false);
        if (!valuesDiffer(fields, row.values).length) exact.push(fields);
      }
      const target = selectionKey(request, origin, "document", [payload.label, payload.mode, payload.originalFile]);
      if (exact.length === 1 && sameName.length === 1) {
        recordOmitted(payload, exact[0], request);
        return found(target);
      }
      if (sameName.length === 1 && entry?.target?.id === target.id) {
        return found(target, valuesDiffer(payload, sameName[0].values));
      }
      return sameName.length ? ambiguous([target], "A saved document label has different or ambiguous metadata.") : missing();
    }
    default:
      return missing({ canWrite: false, reason: "UNSUPPORTED_TARGET" });
  }
}

export async function linkRoundProject(page, target, request, origin, submit) {
  await navigate(page, PATH.conditions(target.id), origin);
  const control = conditionsControls.programId(page);
  await control.waitFor();
  if (await control.inputValue() === request.context.project.id) return;
  if (supplied(await control.inputValue())) {
    throw new MigrationError("RECRUITMENT_PROJECT_MISMATCH", "The draft already refers to another program.");
  }
  const selection = (await selectOptions(control)).find((p) => p.value === request.context.project.id
    && !p.disabled && normalized(p.label) === normalized(request.context.project.name)
    && (!p.operatorId || p.operatorId === request.context.operator.id));
  if (!selection) throw new MigrationError("PROGRAM_OPTION_UNCONFIRMED",
    "The verified operator project is unavailable on the recruitment's program form.");
  await control.selectOption(selection.value);
  await submit(draftSave(page));
}

async function configureVariant(page, request) {
  const { payload } = request;
  let service;
  const groups = page.getByRole("group", { name: groupName });
  const count = await groups.count();
  const add = button(page, "Dodaj wariant");
  await add.click();
  const group = groups.nth(count);
  await group.waitFor();
  if (payload.service) {
    const options = (await selectOptions(variantControls.service(group))).filter((option) =>
      option.value && option.value !== "__new" && !option.disabled && normalized(option.label) === normalized(payload.service));
    if (options.length !== 1) {
      throw new MigrationError("SERVICE_CATEGORY_UNAVAILABLE", "The source service category has no unique option in FundPilot.");
    }
    service = options[0].value;
  }
  const applicants = (await selectOptions(variantControls.applicant(group))).filter((option) =>
    !option.disabled && applicantKey(option) === payload.applicant);
  if (applicants.length !== 1) {
    throw new MigrationError("APPLICANT_CATEGORY_UNSUPPORTED", "FundPilot has no unique option for the source applicant category.");
  }
  const selected = await availableFields(group, variantControls, { ...payload, service, applicant: applicants[0].value }, request);
  recordOmitted(payload, selected, request);
  await populate(group, variantControls, selected);
}

async function geographyOptions(page, input, fields) {
  await input.fill(fields.name);
  const candidates = page.getByRole("button", { name: new RegExp(
    "\\(" + fields.code + "\\)$", "u",
  ) }).filter({ visible: true });
  try { await candidates.first().waitFor({ timeout: 3_000 }); }
  catch (error) {
    if (error.name === "TimeoutError") return [];
    throw error;
  }
  const exact = [];
  for (const candidate of await candidates.all()) {
    const name = await candidate.getAttribute("aria-label") ?? await candidate.innerText();
    if (chipMatches(name, fields)) exact.push(candidate);
  }
  return exact;
}

async function addGeography(page, fields) {
  const input = textControl(page, geographyLabel[fields.role]);
  const exact = await geographyOptions(page, input, fields);
  if (exact.length !== 1) throw new MigrationError("GEOGRAPHY_OPTION_UNCONFIRMED", "The autocomplete did not return one matching name and code.");
  await exact[0].click();
  await until(() => selectedGeography(input, fields), "The selected geographic chip could not be verified.");
}

async function addDocument(page, scope, round, request) {
  const fields = request.payload;
  const known = new Set((await listDocuments(page, scope, round)).map((r) => r.id));
  await button(scope, "Dodaj dokument").click();
  const row = await until(async () => {
    const added = (await listDocuments(page, scope, round)).filter((r) => !known.has(r.id));
    return added.length === 1 ? added[0] : null;
  }, "FundPilot did not open one new document requirement.");
  const controls = docsControls(round, row.id);
  const { condition, stage, responsibility, evidence, ...primary } = fields;
  // Mode and requirement determine which controls are mounted.
  await populate(page, controls, { label: primary.label, requirement: primary.requirement, mode: primary.mode });
  const main = await availableFields(page, controls, primary, request);
  const extra = await availableFields(documentScope(row.label), controls, { condition, stage, responsibility, evidence }, request);
  recordOmitted(fields, { ...main, ...extra }, request);
  await populate(page, controls, main);
  await populate(documentScope(row.label), controls, extra);
}

const mime = {
  ".pdf": "application/pdf", ".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".png": "image/png", ".jpg": "image/jpeg", ".zip": "application/zip",
  ".rar": "application/vnd.rar", ".7z": "application/x-7z-compressed", ".tar": "application/x-tar",
  ".gz": "application/gzip", ".tgz": "application/gzip",
};
async function upload(page, scope, request, submit) {
  const picker = fileChooser(scope);
  if (await picker.count() !== 1) throw new MigrationError("UPLOAD_CONTROLS_UNAVAILABLE", "The upload input is missing or ambiguous.");
  const accept = await picker.getAttribute("accept");
  const extension = request.asset.name.slice(request.asset.name.lastIndexOf("."));
  if (accept && !accept.split(",").some((part) => {
    const pattern = part.trim().toLowerCase();
    return pattern === extension || pattern === mime[extension] ||
      (pattern.endsWith("/*") && mime[extension]?.startsWith(pattern.slice(0, -1)));
  })) throw new MigrationError("UPLOAD_TYPE_REJECTED", "FundPilot does not accept this file type on this form.");
  await picker.setInputFiles(request.asset.path);
  // FundPilot can shorten the filename in the accessible queue labels.
  const queueKey = request.asset.name.slice(0, 20);
  const queued = (prefix) => labeled(scope, new RegExp("^" + prefix + " " + queueKey, "iu"));
  const controls = { purpose: () => queued("Cel"), hasFields: () => queued("Pola") };
  const fields = await availableFields(scope, controls, request.payload, request);
  recordOmitted(request.payload, fields, request);
  await populate(scope, controls, fields);
  await submit(button(scope, "Wyślij kolejkę"));
}

export async function writeDetail(page, request, origin, submit) {
  const { operation, payload, context } = request;
  if (["PHYSICAL_FILE", "DOCUMENT_REQUIREMENT"].includes(operation.entityType)) {
    const scope = await openDocuments(page, request, origin);
    if (context.round) await checkDraft(page, request);
    else if (context.owner?.owned !== true || operation.entityType !== "PHYSICAL_FILE") {
      throw new MigrationError("DOCUMENT_SCOPE_UNSUPPORTED", "Use a draft owned by this migration for document writes.");
    }
    if (operation.entityType === "PHYSICAL_FILE") return upload(page, scope, request, submit);
    await addDocument(page, scope, context.round.id, request);
  } else {
    await conditions(page, request, origin);
    await checkDraft(page, request);
    if (operation.entityType === "RECRUITMENT_CONDITIONS") {
      const fields = { ...payload };
      if (await conditionsControls.programId(page).inputValue() !== context.project.id) {
        throw new MigrationError("RECRUITMENT_PROJECT_MISMATCH", "The saved draft has a different project.");
      }
      // The form shows the end date only for the dated closing method.
      await populate(page, conditionsControls, { closing: fields.closing, officialState: fields.officialState });
      const selected = await availableFields(page, conditionsControls, fields, request);
      recordOmitted(payload, selected, request);
      await populate(page, conditionsControls, selected);
    } else if (operation.entityType === "FUNDING_VARIANT") await configureVariant(page, request);
    else if (operation.entityType === "GEOGRAPHY") await addGeography(page, payload);
    else throw new MigrationError("UNSUPPORTED_TARGET", "No recorded FundPilot write exists for this operation.");
  }
  await submit(draftSave(page));
}
