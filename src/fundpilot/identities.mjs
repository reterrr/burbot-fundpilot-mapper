import { comparableUrl, diagnostic, normalized, MigrationError } from "../migration/support.mjs";
import { valuesDiffer } from "../migration/mapping.mjs";
import { observeProjectData } from "./project-owner-data.mjs";
import { PATH, availableDraftSave, button, catalogue, chooseAll, labeled, link, navigate, numericId, projectTarget, readControls,
  selectOptions, settled, targetUrl, textControl, visible } from "./page.mjs";

const DEFAULT_ORIGIN = "https://fundpilot.pl";
const operatorPattern = /^\/dashboard\/admin\/funding\/operators\/(\d+)(?:\/edit)?\/?$/u;
const roundPattern = /^\/dashboard\/admin\/funding\/rounds\/(\d+)(?:\/conditions)?\/?$/u;
const editOperator = /^Edytuj operatora(?: |$)/u;
const openRound = /^Otwórz nabór /u;
const numberState = (scope) => labeled(scope, "Numer oficjalny");
export const operatorControls = {
  name: (s) => textControl(s, "Nazwa operatora"),
  website: (s) => textControl(s, "Strona WWW"),
  email: (s) => textControl(s, "Email"),
  phone: (s) => textControl(s, "Telefon"),
};
export const roundControls = {
  operatorId: (s) => labeled(s, "Operator"),
  name: (s) => textControl(s, "Nazwa robocza naboru"),
  official: (s) => textControl(s, "Numer oficjalny (opcjonalnie)"),
};

export function found(record, differences = [], options = {}) {
  const { fields, ...target } = record;
  return { status: "FOUND_EXACT", target, differences, ...options };
}
export const missing = (options = {}) => ({ status: "NOT_FOUND", ...options });
export const ambiguous = (candidates, message) => ({ status: "AMBIGUOUS",
  candidates: candidates.map(({ id, url }) => ({ id, url })),
  problem: { code: "AMBIGUOUS", message },
});
export const failed = (code, message) => ({ status: "LOOKUP_FAILED", problem: { code, message } });

export function originOf(page) {
  const origin = new URL(page.url()).origin;
  return origin === "null" ? DEFAULT_ORIGIN : origin;
}

async function safeLookup(action) {
  try {
    return await action();
  } catch (error) {
    return error instanceof MigrationError ? failed(error.code, error.message) :
      failed("LOOKUP_FAILED", "Could not confirm a complete FundPilot lookup.");
  }
}

async function listOperators(page, origin) {
  await navigate(page, PATH.operators, origin);
  await textControl(page, "Szukaj operatorów").waitFor();
  await chooseAll(page, "Status");
  return catalogue(page, {
    items: () => page.getByRole("row").filter({ has: page.getByRole("cell") }),
    empty: page.getByText(/^(?:Brak operatorów|Nie znaleziono operatorów)[.!]?$/iu),
    collect: async (row) => {
      const edit = link(row, editOperator);
      const name = await row.getByRole("cell").first().innerText();
      const pointer = targetUrl(await edit.count() ? await edit.first().getAttribute("href") : null,
        page, operatorPattern);
      if (pointer) return { ...pointer, name };
      if (!name.trim()) throw new MigrationError("INCOMPLETE_LOOKUP", "An operator row has no name to open.");
      await row.getByRole("cell", { name, exact: true }).first().click();
      const editLink = link(page, "Edytuj operatora " + name.trim()).filter({ visible: true });
      const selected = targetUrl(await editLink.getAttribute("href"), page, operatorPattern);
      return selected && { ...selected, name };
    },
  });
}

async function readOperator(page, pointer, origin) {
  const url = await navigate(page, pointer.url, origin);
  if (url.pathname.match(operatorPattern)?.[1] !== pointer.id) {
    throw new MigrationError("OPERATOR_IDENTITY_UNCONFIRMED", "The editor did not open the requested FundPilot operator.");
  }
  await operatorControls.name(page).waitFor();
  const record = await readControls(page, operatorControls);
  if (!record.name) throw new MigrationError("INCOMPLETE_LOOKUP", "The operator form has no recorded name.");
  const save = button(page, "Zapisz operatora").filter({ visible: true });
  return { ...pointer, url: new URL(PATH.editOperator(pointer.id), origin).href,
    name: record.name, fields: record, scope: "", editable: await save.count() === 1 && !await save.isDisabled() };
}

const digits = (value) => String(value ?? "").replace(/\D/gu, "");
export function operatorSignals(source, target) {
  return [
    [comparableUrl(source.website), comparableUrl(target.website)],
    [normalized(source.email), normalized(target.email)],
    [digits(source.phone), digits(target.phone)],
  ].filter(([a, b]) => a && b);
}

export async function findExistingOperator(page, operator, {
  origin = originOf(page), mapped, manualId, list = () => listOperators(page, origin), read = (pointer) => readOperator(page, pointer, origin),
} = {}) {
  return safeLookup(async () => {
    const pointers = await list();
    const matches = [];
    const exact = [];
    const named = [];
    for (const pointer of pointers) {
      const target = await read(pointer);
      const signals = operatorSignals(operator, target.fields);
      const name = normalized(operator.name) === normalized(target.name);
      if (name) named.push(target.id);
      const matchesIdentifier = signals.some(([a, b]) => a === b);
      if (name || matchesIdentifier || pointer.id === mapped?.id) matches.push(target);
      // A committed registry ID is strong evidence when the record still has a corroborating field.
      if ((name && matchesIdentifier) ||
          (pointer.id === mapped?.id && (name || matchesIdentifier))) exact.push(target);
    }
    if (manualId) {
      const selected = matches.find(({ id }) => id === manualId && named.includes(id));
      if (!selected) return ambiguous(matches, "The selected operator ID needs a current FundPilot record with the same normalized name.");
      return found({ ...selected, nameUnique: named.length === 1 }, valuesDiffer(operator, selected.fields), { manualConfirmed: true });
    }
    if (exact.length === 1 && (matches.length === 1 ||
        matches.every((m) => m.id === exact[0].id || normalized(m.name) !== normalized(operator.name)))) {
      return found({ ...exact[0], nameUnique: named.length === 1 && named[0] === exact[0].id },
        valuesDiffer(operator, exact[0].fields));
    }
    return matches.length ? ambiguous(matches,
      "Operator identity requires its name and a website or another recorded identifier.") : missing();
  });
}

const projectSelector = (page) => page.getByRole("combobox", { name: "Projekt operatora", exact: true })
  .and(page.locator("select")).filter({ visible: true });

export async function projectOptions(page) {
  const selector = projectSelector(page);
  await selector.waitFor();
  if (await selector.count() !== 1) {
    throw new MigrationError("INCOMPLETE_LOOKUP", "The FundPilot project catalogue could not be enumerated.");
  }
  const options = await selectOptions(selector);
  const entries = options.filter(({ value }) => numericId(value));
  if (!options.length || options.some(({ value }) => value && !numericId(value)) ||
      entries.some(({ label }) => !label) || new Set(entries.map(({ value }) => value)).size !== entries.length) {
    throw new MigrationError("INCOMPLETE_LOOKUP", "The FundPilot project catalogue has an unknown placeholder or incomplete state.");
  }
  return entries;
}

async function libraryEntries(page, origin) {
  await navigate(page, PATH.library, origin);
  return projectOptions(page);
}

function optionOwnership(option, kind) {
  return [...new Set([numericId(option.operatorId), numericId(option.groupOperatorId)].filter(Boolean))]
    .map((operatorId) => ({ kind, operatorId }));
}

async function readProjectSelection(page, pointer, url) {
  const selector = projectSelector(page);
  await selector.waitFor();
  if (url.pathname !== PATH.library || url.searchParams.get("programId") !== pointer.id ||
      await selector.count() !== 1 || await selector.inputValue() !== pointer.id) return { evidence: [] };
  const options = (await selectOptions(selector)).filter(({ value }) => value === pointer.id);
  if (options.length !== 1) return { evidence: [] };
  // The creation form's operator control can be disabled or preselected. Use
  // saved option metadata and explicitly labelled owner links on the record.
  const area = page.getByRole("region", { name: "Projekt operatora", exact: true }).filter({ visible: true });
  const [option] = options;
  const evidence = optionOwnership(option, "SAVED_PROJECT_OPTION");
  if (await area.count() === 1) {
    const ownerLinks = link(area, /^(?:Potwierdzony operator|Operator finansujący)(?:$|\s*[:–-])/iu)
      .filter({ visible: true });
    for (const ownerLink of await ownerLinks.all()) {
      if (await ownerLink.evaluate((element) => Boolean(element.closest("form")))) continue;
      const owner = targetUrl(await ownerLink.getAttribute("href"), page, operatorPattern);
      if (owner) evidence.push({ kind: "SAVED_PROJECT_OWNER_LINK", operatorId: owner.id, url: owner.url });
    }
  }
  return { option, evidence };
}

export async function readProjectOwnership(page, pointer, origin, { detailed = false } = {}) {
  const observer = observeProjectData(page, pointer.id, origin);
  try {
    const url = await navigate(page, pointer.url, origin);
    const selection = await readProjectSelection(page, pointer, url);
    const server = await observer.finish();
    const evidence = selection.option ? [...selection.evidence, ...server.evidence] : [];
    return { option: selection.option, evidence, ...(detailed && { server }) };
  } finally {
    observer.close();
  }
}

export async function inspectProjectOwner(page, projectId, origin) {
  const pointer = projectTarget(origin, projectId);
  const { option, evidence, server } = await readProjectOwnership(page, pointer, origin, { detailed: true });
  const operatorIds = [...new Set(evidence.map(({ operatorId }) => operatorId))];
  const result = !option ? "PROJECT_SELECTION_UNCONFIRMED" : operatorIds.length > 1 ? "PROJECT_OWNER_CONFLICT" :
    operatorIds.length === 1 ? "PROJECT_OWNER_CONFIRMED" : "PROJECT_OWNER_UNCONFIRMED";
  return {
    version: 1, projectId, projectUrl: pointer.url, result, operatorIds,
    evidence: evidence.map((item) => ({ projectId, ...item })),
    observations: option ? server.observations : [...server.evidence, ...server.observations],
    responses: server.responses,
  };
}

function projectIssue(code, message, candidates) {
  return { status: "AMBIGUOUS", candidates, problem: { code, message } };
}

export async function findExistingOperatorProject(page, project, operatorId, {
  origin = originOf(page), mapped, pending, writeEvidence = [], confirmation, manual,
  list = () => libraryEntries(page, origin),
  read = (pointer) => readProjectOwnership(page, pointer, origin),
  otherMapped = () => false,
} = {}) {
  return safeLookup(async () => {
    if (!numericId(operatorId)) return failed("PROJECT_OPERATOR_REQUIRED", "Resolve the FundPilot operator first.");
    const entries = await list();
    const pinnedId = mapped?.id ?? manual?.targetProjectId;
    const sameName = (option) => normalized(option.label) === normalized(project.name);
    const sameCode = (option) => Boolean(project.code && option.code && normalized(project.code) === normalized(option.code));
    const matches = entries.filter((option) => pinnedId ? option.value === pinnedId : sameName(option) || sameCode(option));
    // Retain the rename safeguard when the catalogue has no source-identity match.
    const options = matches.length || pinnedId ? matches : entries.filter((option) =>
      (!project.code || !option.code) && (!numericId(option.operatorId) || option.operatorId === operatorId));
    const candidates = [];
    for (const option of options) {
      const pointer = projectTarget(origin, option.value);
      let detail;
      try {
        detail = await read(pointer);
      } catch (error) {
        detail = { evidence: [], problem: diagnostic(error, "Could not reopen the saved FundPilot project.") };
      }
      const evidence = [...optionOwnership(option, "CATALOGUE_OPTION"), ...detail.evidence,
        ...writeEvidence.filter((item) => item.projectId === pointer.id && numericId(item.operatorId))];
      const reopened = detail.option;
      const codeConflict = Boolean(project.code && option.code && !sameCode(option));
      const detailConflict = reopened && (normalized(reopened.label) !== normalized(option.label) ||
        (reopened.code && option.code && normalized(reopened.code) !== normalized(option.code)) ||
        (reopened.code && project.code && !sameCode(reopened)));
      const knownIdentity = mapped?.id === pointer.id && !pending && !manual;
      const identityMatches = Boolean((sameName(option) || sameCode(option) || knownIdentity) &&
        !codeConflict && !detailConflict);
      const reviewed = manual ?? confirmation;
      if (identityMatches && reviewed?.targetProjectId === pointer.id && reviewed.targetOperatorId === operatorId) {
        evidence.push({ kind: "MANUAL_CONFIRMATION", operatorId });
      }
      const ownerIds = [...new Set(evidence.map(({ operatorId }) => operatorId))];
      const ownership = ownerIds.some((id) => id !== operatorId) ? "MISMATCH" :
        ownerIds.length ? "CONFIRMED" : "UNKNOWN";
      const claimed = otherMapped({ ...pointer, scope: operatorId });
      if (!matches.length && (ownership !== "CONFIRMED" || claimed)) continue;
      candidates.push({ ...pointer, name: option.label, exists: true, identityMatches, ownership, ownerIds, evidence,
        ...(option.code && { code: option.code }), ...(reopened && { reopened: true }),
        ...(detail.problem && { readProblem: detail.problem }),
        ...(claimed && { claimed: true }) });
    }
    if (pinnedId && !candidates.length) {
      candidates.push({ ...projectTarget(origin, pinnedId), exists: null, identityMatches: false, ownership: "UNKNOWN" });
    }
    if (writeEvidence.some(({ projectId }) => mapped?.id && projectId !== mapped.id)) {
      return projectIssue("PROJECT_IDENTITY_UNCONFIRMED", "The write returned conflicting FundPilot project IDs.", candidates);
    }
    const matching = candidates.filter(({ identityMatches }) => identityMatches);
    const exact = matching.filter(({ ownership, claimed }) => ownership === "CONFIRMED" && !claimed);
    if (exact.length === 1 && matching.every((candidate) => candidate === exact[0] ||
        candidate.ownership === "MISMATCH" && candidate.ownerIds.length === 1 && !pinnedId)) {
      const { id, url, name } = exact[0];
      return found({ id, url, name, scope: operatorId, operatorId },
        normalized(name) === normalized(project.name) ? [] : ["name"],
        { candidates, ...(manual && { projectConfirmedManually: true }) });
    }
    if (matching.some(({ claimed }) => claimed)) {
      return projectIssue(manual ? "PROJECT_MAP_CONFLICT" : "TARGET_ALREADY_CLAIMED",
        "The FundPilot project ID is already recorded for another Burbot identity.", candidates);
    }
    if (pinnedId && candidates.some(({ ownership }) => ownership === "MISMATCH") ||
        !exact.length && matching.length && matching.every(({ ownership }) => ownership === "MISMATCH")) {
      return projectIssue("PROJECT_OWNER_MISMATCH", "Saved ownership evidence conflicts with the expected operator.", candidates);
    }
    if (!exact.length && matching.some(({ ownership }) => ownership === "UNKNOWN")) {
      return projectIssue("PROJECT_OWNER_UNCONFIRMED",
        "The project is in FundPilot. No authoritative owner was found in the saved UI or observed project data.", candidates);
    }
    if (candidates.length) {
      return projectIssue("PROJECT_IDENTITY_UNCONFIRMED", "Identify the saved FundPilot project that matches this Burbot project.", candidates);
    }
    if (pending) {
      return projectIssue("WRITE_OUTCOME_UNKNOWN", "The previous project submit has no confirmed match in the catalogue.", []);
    }
    return missing();
  });
}

export async function findExistingSharedProject(page, project, {
  origin = originOf(page), members = [],
} = {}) {
  return safeLookup(async () => {
    await navigate(page, PATH.library, origin);
    await labeled(page, "Projekt operatora").waitFor();
    const shared = labeled(page, /^Projekt współdzielony$/iu);
    if (await visible(shared) !== 1) return {
      ...failed("SHARED_PROJECT_UNSUPPORTED", "FundPilot did not expose a shared-project catalogue."), unsupportedSurface: true,
    };
    const options = (await selectOptions(shared)).filter((o) => numericId(o.value) &&
      normalized(o.label) === normalized(project.name));
    const exact = options.filter((o) => members.length > 1 && o.members &&
      members.slice().sort().join(",") === o.members.split(",").sort().join(","));
    if (exact.length === 1 && options.length === 1) {
      const record = exact[0];
      return found({ id: record.value, url: new URL(PATH.library, origin).href, scope: "shared" });
    }
    return options.length ? ambiguous(options.map((o) => ({ id: o.value })),
      "Confirm the shared project and its operator-project memberships.") :
      missing({ canWrite: false, reason: "SHARED_PROJECT_UNSUPPORTED" });
  });
}

function roundPointer(page, href) {
  return targetUrl(href, page, roundPattern);
}

// FundPilot can render an unversioned round in a plain overlay, not necessarily
// role=dialog. When multiple actions are visible, locate the one near the exact
// selected round heading, rather than relying on dialog roles or DOM order.
// The read-only DOM probe returns only integer distances, never page text.
async function selectRoundAction(actions, roundName) {
  const distances = await actions.evaluateAll((buttons, selected) => {
    const normalize = (value) => String(value ?? "").trim().replace(/\s+/gu, " ").toLocaleLowerCase("pl-PL");
    return buttons.map((button) => {
      let parent = button.parentElement;
      for (let distance = 1; parent && parent !== document.body; distance++, parent = parent.parentElement) {
        // A page-level <main> also contains headings from unrelated modals.
        // Never allow such a container to associate a button with the wrong round.
        if (parent.matches("main,[role='main'],#__next,#root,html")) continue;
        const heading = parent.querySelectorAll("h1,h2,h3,h4,h5,h6,[role='heading']");
        if ([...heading].some((item) => normalize(item.textContent) === normalize(selected))) return distance;
      }
      return null;
    });
  }, roundName);
  if (distances.length === 1) return { action: actions.first(),
    diagnostic: { visibleActions: 1, titleMatches: Number(distances[0] !== null), method: "UNIQUE_ACTION" } };
  const ranked = distances.map((distance, index) => ({ index, distance }))
    .filter((entry) => entry.distance !== null).sort((a, b) => a.distance - b.distance);
  const diagnostic = { visibleActions: distances.length, titleMatches: ranked.length,
    closestTitleMatches: ranked.length ? ranked.filter((r) => r.distance === ranked[0].distance).length : 0 };
  if (ranked.length && (!ranked[1] || ranked[0].distance < ranked[1].distance)) {
    return { action: actions.nth(ranked[0].index), diagnostic: { ...diagnostic, method: "SELECTED_ROUND_TITLE" } };
  }
  return { action: null, diagnostic: { ...diagnostic, method: "AMBIGUOUS" } };
}

// Restore the actual catalogue URL rather than a modal URL, and validate the
// SAME list position after navigation. Namesake rounds are legal: requiring a
// globally unique title incorrectly marks an otherwise complete list as failed.
async function restoreRecruitmentList(page, origin, catalogueUrl, row, name, expectedCount, onStep, rowPosition) {
  onStep("RESTORE_LIST", { rowPosition });
  const url = new URL(catalogueUrl);
  if (url.origin !== origin || url.pathname !== PATH.funding) {
    throw new MigrationError("INCOMPLETE_LOOKUP",
      "The recruitment editor did not originate from the FundPilot catalogue.");
  }
  url.searchParams.delete("roundId");
  await navigate(page, url.href, origin);
  await page.getByRole("searchbox", { name: "Szukaj naboru", exact: true })
    .waitFor({ state: "visible" });
  const rows = button(page, openRound).filter({ visible: true });
  const restoredCount = await rows.count();
  const restoredName = restoredCount === expectedCount ?
    (await row.getAttribute("aria-label") ?? await row.innerText()).replace(openRound, "").trim() : "";
  const positionMatches = restoredCount === expectedCount && normalized(restoredName) === normalized(name);
  onStep("RESTORE_LIST", { rowPosition, expectedRows: expectedCount, restoredRows: restoredCount,
    positionMatches });
  if (!positionMatches) {
    throw new MigrationError("RECRUITMENT_LIST_CHANGED",
      "The recruitment list changed after opening the editor; lookup cannot continue safely.");
  }
}

async function listRecruitments(page, origin, { onStep = () => {} } = {}) {
  const pattern = /^Zmień warunki i źródła$/u;
  onStep("NAVIGATE_FUNDING");
  await navigate(page, PATH.funding, origin);
  onStep("WAIT_SEARCHBOX");
  await page.getByRole("searchbox", { name: "Szukaj naboru", exact: true }).waitFor();
  onStep("RESET_STATUS_FILTER");
  await chooseAll(page, "Status");
  onStep("RESET_OPERATOR_FILTER");
  await chooseAll(page, "Operator");
  onStep("ENUMERATE_ROWS");
  let examinedRows = 0;
  return catalogue(page, {
    items: () => button(page, openRound),
    empty: page.getByText(/^(?:Brak naborów|Nie znaleziono naborów)[.!]?$/iu),
    collect: async (row) => {
      const rowPosition = ++examinedRows;
      const operatorId = numericId(await row.getAttribute("data-operator-id"));
      const id = numericId(await row.getAttribute("data-round-id"));
      onStep("READ_ROW", { rowPosition, roundId: id });
      const name = (await row.getAttribute("aria-label") ?? await row.innerText()).replace(openRound, "").trim();
      if (id) return { id, operatorId, name, url: new URL(PATH.conditions(id), origin).href };
      // Read the control ID before the click: opening a round can re-render the
      // listing into a modal, invalidating the original row locator.
      const panelId = await row.getAttribute("aria-controls");
      const catalogueUrl = page.url();
      const catalogueCount = await button(page, openRound).filter({ visible: true }).count();
      onStep("EXPAND_ROW", { rowPosition });
      await row.click();
      const panel = panelId ? page.locator("[id=" + JSON.stringify(panelId) + "]") : page;
      const edit = link(panel, pattern).or(button(panel, pattern)).filter({ visible: true });
      const firstVersionButtons = button(page, "Utwórz pierwszą wersję").filter({ visible: true });
      onStep("WAIT_ROUND_ACTION");
      await firstVersionButtons.or(edit).first().waitFor({ state: "visible" });
      if (await firstVersionButtons.count()) {
        // Next.js can render the modal before its roundId query is committed.
        // Wait for that URL and never infer identity from the modal title.
        await page.waitForURL((url) => url.origin === origin && url.pathname === PATH.funding &&
          Boolean(numericId(url.searchParams.get("roundId"))));
        const modalRoundId = numericId(new URL(page.url()).searchParams.get("roundId"));
        // The live overlay may lack role=dialog; a nested dialog or another
        // visible card can also contain a matching button. Anchor duplicate
        // actions to the exact selected round title, not a global .first().
        const selection = await selectRoundAction(firstVersionButtons, name);
        onStep("WAIT_ROUND_ACTION", { rowPosition, ...selection.diagnostic, roundIdPresent: Boolean(modalRoundId) });
        if (!modalRoundId || !selection.action) {
          throw new MigrationError("FIRST_VERSION_ACTION_AMBIGUOUS",
            "Cannot select the first-version action for this exact FundPilot recruitment.");
        }
        const firstVersion = selection.action;
        // Opening an editor is GET-only; assigning a version requires SAVE.
        // The read-only request guard blocks any unexpected write request.
        onStep("OPEN_FIRST_VERSION", { rowPosition, roundId: modalRoundId });
        await firstVersion.click();
        onStep("WAIT_FIRST_VERSION_EDITOR", { rowPosition, roundId: modalRoundId });
        await page.waitForURL((url) => roundPattern.test(url.pathname));
        const pointer = roundPointer(page, page.url());
        if (!pointer || pointer.id !== modalRoundId) {
          throw new MigrationError("INCOMPLETE_LOOKUP",
            "The first-version editor does not match the selected recruitment.");
        }
        onStep("EDITOR_CONFIRMED", { rowPosition, roundId: pointer.id });
        await restoreRecruitmentList(page, origin, catalogueUrl, row, name,
          catalogueCount, onStep, rowPosition);
        return { ...pointer, name, operatorId };
      }
      // Older/versioned rounds expose 'Zmień warunki i źródła'. The live UI
      // can show several such buttons with no aria-controls, so apply the
      // same exact-title association as for unversioned first-version modals.
      onStep("WAIT_EDITOR", { rowPosition });
      await edit.first().waitFor({ state: "visible" });
      const editorSelection = await selectRoundAction(edit, name);
      const selectedUrl = new URL(page.url());
      const modalRoundId = selectedUrl.origin === origin && selectedUrl.pathname === PATH.funding
        ? numericId(selectedUrl.searchParams.get("roundId")) : null;
      onStep("WAIT_EDITOR", { rowPosition, ...editorSelection.diagnostic,
        roundIdPresent: Boolean(modalRoundId) });
      if (!editorSelection.action) {
        throw new MigrationError("ROUND_EDITOR_ACTION_AMBIGUOUS",
          "Cannot identify one edit action for the selected FundPilot recruitment.");
      }
      const selectedEdit = editorSelection.action;
      const href = await selectedEdit.getAttribute("href");
      const relatedOperator = operatorId ?? await operatorFrom(panel, page);
      let pointer = roundPointer(page, href);
      if (pointer && modalRoundId && pointer.id !== modalRoundId) {
        throw new MigrationError("ROUND_EDITOR_ID_MISMATCH",
          "The selected editor link does not match the opened recruitment.");
      }
      if (!pointer) {
        onStep("OPEN_EDITOR", { rowPosition });
        await selectedEdit.click();
        await page.waitForURL((url) => url.origin === origin && roundPattern.test(url.pathname));
        pointer = roundPointer(page, page.url());
        if (!pointer || (modalRoundId && pointer.id !== modalRoundId)) {
          throw new MigrationError("ROUND_EDITOR_ID_MISMATCH",
            "The opened editor does not match the selected recruitment.");
        }
      }
      onStep("EDITOR_CONFIRMED", { rowPosition, roundId: pointer.id });
      // Also close the modal when the editor was an <a href> and no click was
      // needed: otherwise the next catalogue item could be covered by it.
      await restoreRecruitmentList(page, origin, catalogueUrl, row, name,
        catalogueCount, onStep, rowPosition);
      return { ...pointer, name, operatorId: relatedOperator };
    },
  });
}

async function operatorFrom(scope, page) {
  const control = labeled(scope, "Operator");
  if (await visible(control) === 1) return numericId(await control.inputValue().catch(() => null));
  const links = scope.locator('a[href*="/funding/operators/"]').filter({ visible: true });
  if (await links.count() === 1) return targetUrl(await links.getAttribute("href"), page, operatorPattern)?.id;
  return null;
}

export async function readRound(page, pointer, origin) {
  const url = await navigate(page, PATH.conditions(pointer.id), origin);
  if (url.pathname.match(roundPattern)?.[1] !== pointer.id) {
    throw new MigrationError("ROUND_EDITOR_ID_MISMATCH", "The editor did not open the requested FundPilot recruitment.");
  }
  const program = labeled(page, "Istniejący program");
  await program.waitFor();
  const fields = await readControls(page, {
    ...roundControls,
    programId: () => program, officialState: numberState,
    official: (s) => textControl(s, "Oficjalny identyfikator"),
    announcementUrl: (s) => textControl(s, /^Adres oficjalnego/iu),
    startDate: (s) => labeled(s, "Data rozpoczęcia naboru"),
    endDate: (s) => labeled(s, "Data zakończenia naboru"),
  });
  const selectedProgram = (await selectOptions(program)).find((o) => o.value === fields.programId);
  const ownerIds = [...new Set([numericId(fields.operatorId), numericId(pointer.operatorId),
    await operatorFrom(page, page)].filter(Boolean))];
  const operatorId = ownerIds[0] ?? numericId(selectedProgram?.operatorId);
  const name = fields.name || pointer.name;
  return { id: pointer.id, url: new URL(PATH.conditions(pointer.id), origin).href, name, ownerIds,
    operatorId, scope: operatorId || "", projectId: numericId(fields.programId),
    fields: { ...fields, name }, storedFields: Object.keys(fields),
    draft: await availableDraftSave(page) };
}

export async function findExistingRecruitment(page, recruitment, operatorId, {
  origin = originOf(page), project, mapped, pending, list = () => listRecruitments(page, origin),
  read = (pointer) => readRound(page, pointer, origin),
} = {}) {
  return safeLookup(async () => {
    if (!numericId(operatorId) || !numericId(project?.id)) {
      return failed("RECRUITMENT_SCOPE_REQUIRED", "Resolve the FundPilot operator and project first.");
    }
    const pointers = await list();
    const candidates = [];
    const exact = [];
    for (const pointer of pointers) {
      if (pointer.operatorId && pointer.operatorId !== operatorId && pointer.id !== mapped?.id) continue;
      const target = await read(pointer);
      const sameName = normalized(recruitment.name) === normalized(target.name);
      const sameNumber = recruitment.official && target.fields.official
        && normalized(recruitment.official) === normalized(target.fields.official);
      const mappedId = mapped?.id === target.id;
      const sameOperator = target.operatorId === operatorId;
      const sameProject = target.projectId === project.id;
      if ((!sameName && !sameNumber && !mappedId) || (!sameOperator && target.operatorId && !mappedId)) continue;
      if (!mappedId && sameName && recruitment.official && target.fields.official && !sameNumber) continue;
      const dateOrUrl = (recruitment.announcementUrl &&
        comparableUrl(recruitment.announcementUrl) === comparableUrl(target.fields.announcementUrl)) ||
        (recruitment.startDate && recruitment.startDate === target.fields.startDate &&
          (!recruitment.endDate || recruitment.endDate === target.fields.endDate));
      const match = { ...target, project };
      candidates.push(match);
      if (sameOperator && ((sameProject && (sameNumber || (sameName && (dateOrUrl || mappedId)))) ||
          (pending && !target.projectId && target.draft && (mappedId && (sameName || sameNumber)
            || !mapped?.id && sameNumber && sameName)))) {
        exact.push(match);
      }
    }
    if (exact.length === 1 && candidates.length === 1) {
      const target = exact[0];
      const differences = valuesDiffer({ name: recruitment.name,
        ...(recruitment.official && { official: recruitment.official }) }, target.fields);
      if (target.projectId !== project.id) differences.push("projectId");
      return found(target, differences, { canContinue: differences.length === 1 &&
        differences[0] === "projectId" && Boolean(pending && target.draft && !target.projectId),
        recoveredByPending: Boolean(pending && !mapped?.id && target.draft) });
    }
    return candidates.length ? ambiguous(candidates,
      "Verify the recruitment's operator, project and official number or dated announcement.") : missing();
  });
}

export const identityLists = { listOperators, listRecruitments, libraryEntries, readOperator, readRound, readProjectOwnership };
export { safeLookup, operatorPattern, roundPattern };
