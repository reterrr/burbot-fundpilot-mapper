import { comparableUrl, normalized, MigrationError } from "../migration/support.mjs";
import { valuesDiffer } from "../migration/mapping.mjs";
import { PATH, button, catalogue, chooseAll, labeled, link, navigate, numericId, readControls,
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
      const pointer = targetUrl(await edit.count() ? await edit.first().getAttribute("href") : null,
        page, operatorPattern);
      if (pointer) return pointer;
      const name = await row.getByRole("cell").first().innerText();
      if (!name.trim()) throw new MigrationError("INCOMPLETE_LOOKUP", "An operator row has no name to open.");
      await row.getByRole("cell", { name, exact: true }).first().click();
      const editLink = link(page, "Edytuj operatora " + name.trim()).filter({ visible: true });
      return targetUrl(await editLink.getAttribute("href"), page, operatorPattern);
    },
  });
}

async function readOperator(page, pointer, origin) {
  await navigate(page, pointer.url, origin);
  await operatorControls.name(page).waitFor();
  const record = await readControls(page, operatorControls);
  if (!record.name) throw new MigrationError("INCOMPLETE_LOOKUP", "The operator form has no recorded name.");
  return { ...pointer, name: record.name, fields: record, scope: "" };
}

const digits = (value) => String(value ?? "").replace(/\D/gu, "");
function operatorSignals(source, target) {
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

function projectPointer(origin, id) {
  return { id, url: new URL(PATH.library + "?programId=" + id, origin).href };
}

const projectSelector = (page) => page.getByRole("combobox", { name: "Projekt operatora", exact: true })
  .and(page.locator("select")).filter({ visible: true });

async function libraryEntries(page, origin) {
  await navigate(page, PATH.library, origin);
  const selector = projectSelector(page);
  await selector.waitFor();
  if (await selector.count() !== 1) {
    throw new MigrationError("INCOMPLETE_LOOKUP", "The FundPilot project catalogue could not be enumerated.");
  }
  const options = await selectOptions(selector);
  if (!options.length || options.some(({ value }) => value && !numericId(value))) {
    throw new MigrationError("INCOMPLETE_LOOKUP", "The FundPilot project catalogue has an unknown placeholder or incomplete state.");
  }
  return options.filter(({ value }) => numericId(value));
}

async function readProjectOwnership(page, pointer, origin) {
  const url = await navigate(page, pointer.url, origin);
  const selector = projectSelector(page);
  await selector.waitFor();
  if (url.pathname !== PATH.library || url.searchParams.get("programId") !== pointer.id ||
      await selector.count() !== 1 || await selector.inputValue() !== pointer.id) return { confirmed: false, ids: [] };
  const options = (await selectOptions(selector)).filter(({ value }) => value === pointer.id);
  if (options.length !== 1) return { confirmed: false, ids: [] };
  // The recorder also labels the editable *add project* control "Operator
  // finansujący". Only a read-only owner or a link scoped to the selected
  // project can corroborate an owner from the saved project option.
  const area = page.getByRole("region", { name: "Projekt operatora", exact: true }).filter({ visible: true });
  const owner = labeled(area, "Operator finansujący").filter({ visible: true });
  const scopedLinks = area.locator('a[href*="/funding/operators/"]').filter({ visible: true });
  const pointers = await Promise.all((await scopedLinks.all()).map(async (link) =>
    targetUrl(await link.getAttribute("href"), page, operatorPattern)?.id));
  const readOnlyOwner = await owner.count() === 1 && await owner.isDisabled()
    ? numericId(await owner.inputValue().catch(() => null)) : null;
  const [option] = options;
  return { confirmed: true, option, ids: [numericId(option.operatorId), readOnlyOwner, ...pointers].filter(Boolean) };
}

export async function findExistingOperatorProject(page, project, operatorId, {
  origin = originOf(page), mapped, operator, list = () => libraryEntries(page, origin),
  read = (pointer) => readProjectOwnership(page, pointer, origin),
  otherMapped = () => false,
} = {}) {
  return safeLookup(async () => {
    if (!numericId(operatorId)) return failed("PROJECT_OPERATOR_REQUIRED", "Resolve the FundPilot operator first.");
    const entries = await list();
    const relevant = [];
    const exact = [];
    for (const option of entries) {
      const id = option.value;
      const sameName = normalized(option.label) === normalized(project.name);
      const sameCode = project.code && option.code && normalized(project.code) === normalized(option.code);
      const sameIdentity = sameName || sameCode || id === mapped?.id;
      const catalogueOwner = numericId(option.operatorId);
      if (!sameIdentity && catalogueOwner && catalogueOwner !== operatorId) continue;
      const pointer = projectPointer(origin, id);
      const detail = await read(pointer);
      const scopes = new Set([numericId(option.operatorId), ...detail.ids].filter(Boolean));
      if (operator?.nameUnique && normalized(detail.option?.operatorName) === normalized(operator.name)) scopes.add(operatorId);
      const [scope] = detail.confirmed && detail.option.label === option.label && scopes.size === 1 ? scopes : [];
      if (scope && scope !== operatorId && id !== mapped?.id) continue;
      const target = { ...pointer, scope: scope ?? "", operatorId: scope, name: option.label };
      if (!sameIdentity) {
        if ((scope === operatorId || !scope && catalogueOwner === operatorId) &&
            !mapped && !otherMapped(target) && (!project.code || !option.code)) {
          relevant.push({ ...target, possibleRename: true });
        }
        continue;
      }
      relevant.push(target);
      if (scope === operatorId && (sameName || sameCode || id === mapped?.id)
          && (!project.code || !option.code || sameCode)) exact.push(target);
    }
    if (exact.length === 1 && relevant.every((candidate) => candidate.id === exact[0].id || candidate.possibleRename)) {
      return found(exact[0], normalized(exact[0].name) === normalized(project.name) ? [] : ["name"]);
    }
    return relevant.length ? ambiguous(relevant,
      "Could not uniquely confirm the operator-specific project and its owning operator.") : missing();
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

async function listRecruitments(page, origin) {
  const pattern = /^Zmień warunki i źródła$/u;
  await navigate(page, PATH.funding, origin);
  await page.getByRole("searchbox", { name: "Szukaj naboru", exact: true }).waitFor();
  await chooseAll(page, "Status");
  await chooseAll(page, "Operator");
  return catalogue(page, {
    items: () => button(page, openRound),
    empty: page.getByText(/^(?:Brak naborów|Nie znaleziono naborów)[.!]?$/iu),
    collect: async (row) => {
      const operatorId = numericId(await row.getAttribute("data-operator-id"));
      const id = numericId(await row.getAttribute("data-round-id"));
      const name = (await row.getAttribute("aria-label") ?? await row.innerText()).replace(openRound, "").trim();
      if (id) return { id, operatorId, name, url: new URL(PATH.conditions(id), origin).href };
      await row.click();
      const panelId = await row.getAttribute("aria-controls");
      const panel = panelId ? page.locator("[id=" + JSON.stringify(panelId) + "]") : page;
      const edit = link(panel, pattern).or(button(panel, pattern)).filter({ visible: true });
      await edit.first().waitFor();
      if (await edit.count() !== 1) {
        throw new MigrationError("INCOMPLETE_LOOKUP", "More than one editor is visible for the selected recruitment.");
      }
      const href = await edit.getAttribute("href");
      const relatedOperator = operatorId ?? await operatorFrom(panel, page);
      let pointer = roundPointer(page, href);
      if (!pointer) {
        const previousUrl = page.url();
        await edit.click();
        await page.waitForURL((url) => roundPattern.test(url.pathname));
        pointer = roundPointer(page, page.url());
        await navigate(page, previousUrl, origin);
        await page.getByRole("searchbox", { name: "Szukaj naboru" }).waitFor();
        if (await visible(button(page, "Otwórz nabór " + name)) !== 1) {
          throw new MigrationError("INCOMPLETE_LOOKUP", "The selected recruitment list page could not be restored.");
        }
      }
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
  await navigate(page, PATH.conditions(pointer.id), origin);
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
  const operatorId = numericId(fields.operatorId) ?? pointer.operatorId
    ?? await operatorFrom(page, page) ?? numericId(selectedProgram?.operatorId);
  const name = fields.name || pointer.name;
  return { id: pointer.id, url: new URL(PATH.conditions(pointer.id), origin).href, name,
    operatorId, scope: operatorId || "", projectId: numericId(fields.programId),
    fields: { ...fields, name },
    draft: await visible(button(page, "Zapisz szkic")) === 1 };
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
