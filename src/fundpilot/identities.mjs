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
  nip: (s) => textControl(s, "NIP"),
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
    [digits(source.nip), digits(target.nip)],
  ].filter(([a, b]) => a && b);
}

export async function findExistingOperator(page, operator, {
  origin = originOf(page), mapped, list = () => listOperators(page, origin),
} = {}) {
  return safeLookup(async () => {
    const pointers = await list();
    const matches = [];
    const exact = [];
    const named = [];
    for (const pointer of pointers) {
      const target = await readOperator(page, pointer, origin);
      const signals = operatorSignals(operator, target.fields);
      const name = normalized(operator.name) === normalized(target.name);
      if (name) named.push(target.id);
      const matchesIdentifier = signals.some(([a, b]) => a === b);
      const differentWebsite = comparableUrl(operator.website) && comparableUrl(target.fields.website)
        && comparableUrl(operator.website) !== comparableUrl(target.fields.website);
      if ((name && !differentWebsite) || matchesIdentifier || pointer.id === mapped?.id) matches.push(target);
      // A committed registry ID is strong evidence when the record still has a corroborating field.
      if ((name && matchesIdentifier) ||
          (pointer.id === mapped?.id && (name || matchesIdentifier))) exact.push(target);
    }
    if (exact.length === 1 && (matches.length === 1 ||
        matches.every((m) => m.id === exact[0].id || normalized(m.name) !== normalized(operator.name)))) {
      return found({ ...exact[0], nameUnique: named.length === 1 && named[0] === exact[0].id },
        valuesDiffer(operator, exact[0].fields).filter((field) => field !== "nip"));
    }
    return matches.length ? ambiguous(matches,
      "Operator identity requires its name and a website or another recorded identifier.") : missing();
  });
}

function projectPointer(origin, id) {
  return { id, url: new URL(PATH.library + "?programId=" + id, origin).href };
}

async function libraryEntries(page, origin) {
  await navigate(page, PATH.library, origin);
  const selector = labeled(page, "Projekt operatora");
  await selector.waitFor();
  const filter = labeled(page, "Operator finansujący").filter({ visible: true });
  if (await filter.count() === 1 && await filter.evaluate((el) => el.tagName) === "SELECT") {
    const operators = (await selectOptions(filter)).filter((item) => numericId(item.value) && !item.disabled);
    if (operators.length) {
      const entries = [];
      for (const option of operators) {
        await filter.selectOption(option.value);
        await settled(page);
        for (const project of await selectOptions(selector)) {
          if (numericId(project.value)) entries.push({ ...project, operatorId: project.operatorId ?? option.value });
        }
      }
      const ownership = new Map();
      for (const item of entries) {
        if (ownership.has(item.value) && ownership.get(item.value)?.operatorId !== item.operatorId) {
          throw new MigrationError("INCOMPLETE_LOOKUP", "The library operator filter did not scope projects uniquely.");
        }
        ownership.set(item.value, item);
      }
      return [...ownership.values()];
    }
  }
  return (await selectOptions(selector)).filter((item) => numericId(item.value));
}

export async function findExistingOperatorProject(page, project, operatorId, {
  origin = originOf(page), mapped, operator, list = () => libraryEntries(page, origin),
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
      if (!sameName && !sameCode && id !== mapped?.id) continue;
      const pointer = projectPointer(origin, id);
      let scope = numericId(option.operatorId);
      if (!scope && operator?.nameUnique && normalized(option.operatorName) === normalized(operator.name)) {
        scope = operatorId;
      }
      if (!scope) {
        await navigate(page, pointer.url, origin);
        const owner = labeled(page, "Operator finansujący");
        if (await visible(owner) === 1 && await owner.evaluate((el) => el.tagName) === "SELECT") {
          scope = numericId(await owner.inputValue());
        }
        if (!scope) scope = await operatorFrom(page, page);
      }
      if (scope && scope !== operatorId && id !== mapped?.id) continue;
      const target = { ...pointer, scope: scope ?? "", operatorId: scope, name: option.label };
      relevant.push(target);
      if (scope === operatorId && (sameName || sameCode || id === mapped?.id)
          && (!project.code || !option.code || sameCode)) exact.push(target);
    }
    if (exact.length === 1 && relevant.length === 1) {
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
      const target = await readRound(page, pointer, origin);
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

export const identityLists = { listOperators, listRecruitments, libraryEntries };
export { safeLookup, operatorPattern, roundPattern };
