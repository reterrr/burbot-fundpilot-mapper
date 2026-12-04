import { valuesDiffer } from "../migration/mapping.mjs";
import { geographicName } from "../migration/geography-mapping.mjs";
import { fingerprint, MigrationError, normalized, supplied } from "../migration/support.mjs";
import { ambiguous, found, missing, readProjectOwnership, readRound, roundControls } from "./identities.mjs";
import { PATH, availableDraftSave, button, labeled, link, navigate, numericId, populate, readControls, selectOptions,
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
    code: request.mapMode ? "UNSUPPORTED_EXISTING_UPDATE" : "OPTIONAL_TARGET_CONTROL_UNAVAILABLE", field,
    message: "Pole opcjonalne nie przyjmuje tej wartości w aktualnym formularzu. Zachowano oryginał w raporcie.",
  });
}

async function availableFields(scope, controls, fields, request, report = true, allFields = false) {
  const selected = { ...fields };
  for (const field of allFields ? Object.keys(fields) : request.optional ?? []) {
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

function mappedRowTarget(request, origin, kind, row, entry) {
  const target = selectionKey(request, origin, kind, request.operation.id);
  const prior = entry?.target;
  const compatible = prior?.scope === target.scope && prior.id.startsWith("ui:");
  return { ...target, id: row.targetId ?? (compatible ? prior.id : target.id),
    rowFingerprint: fingerprint(row.values), ...(row.serviceId && { serviceId: row.serviceId }) };
}

function chooseMappedRow(rows, request, entry, origin, kind, similar) {
  const mapped = entry?.target;
  const binding = request.childBinding?.scope === request.context.round.id ? request.childBinding : null;
  const wantedId = numericId(mapped?.id) ?? binding?.targetId;
  const wantedFingerprint = mapped?.rowFingerprint ?? binding?.rowFingerprint;
  const eligible = rows.map((row) => ({ ...row, target: mappedRowTarget(request, origin, kind, row, entry) }))
    .map((row) => ({ ...row, claimed: request.targetClaimed?.(row.target) }));
  const assignable = eligible.filter(({ claimed }) => !claimed);
  const known = assignable.filter(({ target, targetId, values }) => wantedId && targetId === wantedId
    ? Boolean(wantedFingerprint === target.rowFingerprint || similar(values)) :
      !wantedId && wantedFingerprint && wantedFingerprint === target.rowFingerprint);
  if (known.length === 1) return known[0];
  if (known.length > 1 || wantedId) return known;
  const exact = assignable.filter(({ differences }) => !differences.length);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return exact;
  const claimed = eligible.filter((row) => row.claimed && !row.differences.length);
  if (claimed.length) return claimed;
  if (wantedFingerprint || entry?.pending) return [];
  const candidates = assignable.filter(({ values }) => similar(values));
  return candidates.length === 1 ? candidates[0] : candidates;
}

async function selectedRow(rows, lookup) {
  const { target } = lookup;
  const matches = rows.filter(({ targetId, values }) =>
    (!numericId(target.id) || targetId === target.id) && fingerprint(values) === target.rowFingerprint);
  if (matches.length !== 1) {
    throw new MigrationError("EXISTING_ROW_CHANGED", "The saved editor row changed or became ambiguous before the update.");
  }
  return matches[0];
}

async function conditions(page, request, origin) {
  const { round } = request.context;
  if (!round || !numericId(round.id)) throw new MigrationError("ROUND_SCOPE_UNAVAILABLE", "Resolve the FundPilot recruitment first.");
  const url = await navigate(page, PATH.conditions(round.id), origin);
  const program = conditionsControls.programId(page);
  await program.waitFor();
  if (request.mapMode) {
    const operator = labeled(page, "Operator").filter({ visible: true });
    const liveOperator = await operator.count() === 1 ? numericId(await operator.inputValue().catch(() => null)) : null;
    if (url.pathname !== PATH.conditions(round.id) || await program.inputValue() !== request.context.project?.id ||
        liveOperator && liveOperator !== round.operatorId || request.context.project?.operatorId !== round.operatorId) {
      throw new MigrationError("RECRUITMENT_PROJECT_SCOPE_MISMATCH", "The saved editor no longer matches the verified round and project.");
    }
  }
}

function draftSave(page) {
  return button(page, "Zapisz szkic").filter({ visible: true });
}

async function checkDraft(page, request) {
  const parent = request.context.round ?? request.context.owner;
  if (!(parent?.owned === true || request.mapMode && parent?.mapVerified === true) || !await availableDraftSave(page)) {
    throw new MigrationError(request.mapMode ? "UNSUPPORTED_EXISTING_UPDATE" : "DRAFT_REQUIRED",
      "The verified FundPilot record has no available draft save action for this operation.");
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
  if (request.mapMode && round && new URL(page.url()).pathname !== PATH.conditions(round.id)) {
    throw new MigrationError("DOCUMENT_SCOPE_UNSUPPORTED", "The documents editor changed to a different recruitment.");
  }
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
    const scope = documentScope(label);
    docs.push({ id, label, values, targetId: await scope.count() === 1
      ? numericId(await scope.getAttribute("data-document-id")) : null });
  }
  return docs;
}

async function variants(scope) {
  const result = [];
  for (const group of await scope.getByRole("group", { name: groupName }).all()) {
    const values = await readControls(group, variantControls);
    let serviceId;
    if (supplied(values.service)) {
      const match = (await selectOptions(variantControls.service(group))).find((o) => o.value === values.service);
      serviceId = numericId(match?.value);
      if (match) values.service = match.label;
    }
    if (supplied(values.applicant)) {
      const match = (await selectOptions(variantControls.applicant(group)))
        .find((o) => o.value === values.applicant);
      if (match) values.applicant = applicantKey(match);
    }
    result.push({ values, group, serviceId, targetId: numericId(await group.getAttribute("data-variant-id")) });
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
      if (chips.length) return chips.map((node) => ({
        label: node.dataset.teryt ? (node.dataset.name ?? node.textContent) + " (" + node.dataset.teryt + ")" :
          (node.getAttribute("aria-label") ?? "").replace(/^Usuń(?: obszar)?\s+/iu, ""),
        targetId: node.closest("[data-geography-id]")?.dataset.geographyId,
      }));
    }
    return [];
  });
  return names.find(({ label }) => chipMatches(label, fields));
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
      const actual = await readControls(page, conditionsControls);
      if (request.mapMode) await stageConditions(page, request, payload);
      const fields = { ...await availableFields(page, conditionsControls, payload, request, false, request.mapMode),
        programId: context.project.id };
      const diff = valuesDiffer(fields, actual);
      const target = { ...context.round, scope: context.round.id };
      if (request.mapMode) {
        recordOmitted(payload, fields, request);
        const canUpdate = await availableDraftSave(page);
        return found(target, diff, { canUpdate });
      }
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
      const saved = await variants(page);
      if (request.mapMode) {
        const rows = saved.map((row) => {
          const fields = usableSavedFields(payload, row.values, request);
          return { ...row, fields, differences: valuesDiffer(fields, row.values) };
        });
        const similar = (values) => ["service", "applicant", "companySize", "contribution", "notes"].every((field) =>
          normalized(values[field]) === normalized(payload[field]));
        const selected = chooseMappedRow(rows, request, entry, origin, "funding", similar);
        const canUpdate = await availableDraftSave(page);
        if (!Array.isArray(selected)) {
          if (!selected.differences.length) recordOmitted(payload, selected.fields, request);
          return found(selected.target, selected.differences, { canUpdate });
        }
        if (selected.length) return ambiguous(selected.map(({ target }) => target), "Several saved variants match these terms in this recruitment.");
        return missing({ canWrite: canUpdate, reason: "UNSUPPORTED_EXISTING_UPDATE" });
      }
      const rows = saved.map(({ values }) => values);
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
      const selected = await selectedGeography(input, payload);
      if (selected) {
        const values = [payload.role, payload.code];
        return found(request.mapMode ? mappedRowTarget(request, origin, "geography",
          { values, targetId: numericId(selected.targetId) }, entry) : selectionKey(request, origin, "geography", values));
      }
      const count = await geographyOptions(page, input, payload).then((options) => options.length)
        .finally(() => input.fill(""));
      return count === 1 ? missing({ additive: request.mapMode }) : missing({ canWrite: false, reason: "GEOGRAPHY_OPTION_UNCONFIRMED",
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
      if (request.mapMode && !exact.length && (!entry?.pending || !possible.length) &&
          (!entry?.target || entry.verifiedFileDigest && entry.verifiedFileDigest !== asset.sha256)) {
        return missing({ additive: Boolean(entry?.target),
          canWrite: await visible(button(scope, "Wyślij kolejkę")) === 1 || await fileChooser(scope).count() === 1,
          reason: "UNSUPPORTED_EXISTING_UPDATE" });
      }
      if (exact.length || possible.length) return ambiguous([...new Set([...exact, ...possible])],
        "Review the existing file identity. Its name alone cannot confirm the content digest.");
      if (entry?.target && files.some((file) => file.id === entry.target.id)) {
        if (request.mapMode) return ambiguous(files.filter((file) => file.id === entry.target.id),
          "The recorded upload exists, but its bytes could not be verified.");
        return found(files.find((file) => file.id === entry.target.id), ["sha256"]);
      }
      return missing({ canWrite: await visible(button(scope, "Wyślij kolejkę")) === 1 ||
        await fileChooser(scope).count() === 1, reason: "UPLOAD_CONTROLS_UNAVAILABLE" });
    }
    case "DOCUMENT_REQUIREMENT": {
      if (!context.round) return missing({ canWrite: false, reason: "DOCUMENT_SCOPE_UNSUPPORTED" });
      const scope = await openDocuments(page, request, origin);
      const rows = await listDocuments(page, scope, context.round.id);
      const sameName = rows.filter((row) => normalized(row.values.label) === normalized(payload.label));
      const mappedRows = request.mapMode ? rows.filter((row) => sameName.includes(row) ||
        fingerprint(row.values) === entry?.target?.rowFingerprint) : sameName;
      const examined = [];
      for (const row of mappedRows) {
        const controls = docsControls(context.round.id, row.id);
        const unscoped = Object.fromEntries(Object.keys(documentFields).map((field) => [field, controls[field]]));
        const main = await availableFields(page, unscoped, payload, request, false);
        const scoped = Object.fromEntries(["condition", "stage", "responsibility", "evidence"].map((key) => [key, controls[key]]));
        const fields = await availableFields(documentScope(row.label), scoped, main, request, false);
        examined.push({ ...row, fields, differences: valuesDiffer(fields, row.values) });
      }
      if (request.mapMode) {
        const selected = chooseMappedRow(examined, request, entry, origin, "document",
          (values) => values.mode === payload.mode && normalized(values.label) === normalized(payload.label));
        const canUpdate = await availableDraftSave(page);
        if (!Array.isArray(selected)) {
          if (!selected.differences.length) recordOmitted(payload, selected.fields, request);
          return found(selected.target, selected.differences, { canUpdate });
        }
        if (selected.length) return ambiguous(selected.map(({ target }) => target), "Several saved requirements match this document.");
        return missing({ canWrite: canUpdate, reason: "UNSUPPORTED_EXISTING_UPDATE" });
      }
      const exact = examined.filter(({ differences }) => !differences.length).map(({ fields }) => fields);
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
  if (await selectRoundProject(page, request)) await submit(draftSave(page));
}

async function selectRoundProject(page, request) {
  const control = conditionsControls.programId(page);
  await control.waitFor();
  if (await control.inputValue() === request.context.project.id) return false;
  if (supplied(await control.inputValue())) {
    throw new MigrationError("RECRUITMENT_PROJECT_MISMATCH", "The draft already refers to another program.");
  }
  const selection = (await selectOptions(control)).find((p) => p.value === request.context.project.id
    && !p.disabled && normalized(p.label) === normalized(request.context.project.name)
    && (!p.operatorId || p.operatorId === request.context.operator.id));
  if (!selection) throw new MigrationError("PROGRAM_OPTION_UNCONFIRMED",
    "The verified operator project is unavailable on the recruitment's program form.");
  await control.selectOption(selection.value);
  return true;
}

export async function updateRound(page, lookup, request, origin, submit) {
  const current = await readRound(page, lookup.target, origin);
  if (current.ownerIds.length !== 1 || current.ownerIds[0] !== request.context.operator.id ||
      normalized(current.name) !== normalized(lookup.target.name) ||
      current.projectId && current.projectId !== request.context.project.id) {
    throw new MigrationError("RECRUITMENT_PROJECT_SCOPE_MISMATCH", "The saved recruitment changed before the update.");
  }
  await checkDraft(page, { ...request, context: { ...request.context, round: lookup.target } });
  const changes = new Set(lookup.differences.filter((field) => !lookup.unsupportedUpdate?.includes(field)));
  if (changes.has("projectId")) await selectRoundProject(page, request);
  await populate(page, { ...conditionsControls, name: roundControls.name }, {
    ...(changes.has("name") && { name: request.payload.name }),
    ...(changes.has("official") && { officialState: "provided", official: request.payload.official }),
  });
  await submit(draftSave(page));
}

async function configureVariant(page, request, lookup) {
  const { payload } = request;
  let service;
  const groups = page.getByRole("group", { name: groupName });
  let group;
  if (request.mapMode && lookup.status === "FOUND_EXACT") {
    ({ group } = await selectedRow(await variants(page), lookup));
  } else {
    const count = await groups.count();
    await button(page, "Dodaj wariant").click();
    group = groups.nth(count);
  }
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
  const selected = await availableFields(group, variantControls, { ...payload, service, applicant: applicants[0].value },
    request, true, request.mapMode && lookup.status === "FOUND_EXACT");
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

async function fillDocument(page, scope, round, request, lookup) {
  const fields = request.payload;
  const updating = request.mapMode && lookup.status === "FOUND_EXACT";
  let row;
  if (updating) row = await selectedRow(await listDocuments(page, scope, round), lookup);
  else {
    const known = new Set((await listDocuments(page, scope, round)).map((r) => r.id));
    await button(scope, "Dodaj dokument").click();
    row = await until(async () => {
      const added = (await listDocuments(page, scope, round)).filter((r) => !known.has(r.id));
      return added.length === 1 ? added[0] : null;
    }, "FundPilot did not open one new document requirement.");
  }
  const controls = docsControls(round, row.id);
  const { condition, stage, responsibility, evidence, ...primary } = fields;
  // Mode and requirement determine which controls are mounted.
  await populate(page, controls, { label: primary.label, requirement: primary.requirement, mode: primary.mode });
  const main = await availableFields(page, controls, primary, request, true, updating);
  const extra = await availableFields(documentScope(row.label), controls, { condition, stage, responsibility, evidence },
    request, true, updating);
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

async function stageConditions(page, request, fields) {
  const activation = { closing: fields.closing, officialState: fields.officialState };
  const selected = request.mapMode ? await availableFields(page, conditionsControls, activation, request, false, true) : activation;
  await populate(page, conditionsControls, selected);
}

export async function writeDetail(page, request, origin, submit, lookup) {
  const { operation, payload, context } = request;
  if (["PHYSICAL_FILE", "DOCUMENT_REQUIREMENT"].includes(operation.entityType)) {
    if (request.mapMode && !context.round && context.project) {
      const { option, evidence } = await readProjectOwnership(page, context.project, origin);
      const owners = new Set(evidence.map(({ operatorId }) => operatorId));
      if (!option || owners.size !== 1 || !owners.has(context.project.operatorId)) {
        throw new MigrationError("PROJECT_OWNER_MISMATCH", "Recheck the current owner of the file library before uploading.");
      }
    }
    const scope = await openDocuments(page, request, origin);
    if (context.round) await checkDraft(page, request);
    else if (!(context.owner?.owned === true || request.mapMode && context.owner?.mapVerified === true) ||
        operation.entityType !== "PHYSICAL_FILE") {
      throw new MigrationError("DOCUMENT_SCOPE_UNSUPPORTED", "Use a draft owned by this migration for document writes.");
    }
    if (operation.entityType === "PHYSICAL_FILE") return upload(page, scope, request, submit);
    await fillDocument(page, scope, context.round.id, request, lookup);
  } else {
    await conditions(page, request, origin);
    await checkDraft(page, request);
    if (operation.entityType === "RECRUITMENT_CONDITIONS") {
      const fields = { ...payload };
      if (await conditionsControls.programId(page).inputValue() !== context.project.id) {
        throw new MigrationError("RECRUITMENT_PROJECT_MISMATCH", "The saved draft has a different project.");
      }
      // The form shows the end date only for the dated closing method.
      await stageConditions(page, request, fields);
      const selected = await availableFields(page, conditionsControls, fields, request, true, request.mapMode);
      recordOmitted(payload, selected, request);
      await populate(page, conditionsControls, selected);
    } else if (operation.entityType === "FUNDING_VARIANT") await configureVariant(page, request, lookup);
    else if (operation.entityType === "GEOGRAPHY") await addGeography(page, payload);
    else throw new MigrationError("UNSUPPORTED_TARGET", "No recorded FundPilot write exists for this operation.");
  }
  await submit(draftSave(page));
}
