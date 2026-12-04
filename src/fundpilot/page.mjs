import { setTimeout as pause } from "node:timers/promises";
import { MigrationError, webUrl } from "../migration/support.mjs";

export const PATH = {
  funding: "/dashboard/admin/funding",
  operators: "/dashboard/admin/funding?view=institutions",
  newOperator: "/dashboard/admin/funding/operators/new",
  editOperator: (id) => "/dashboard/admin/funding/operators/" + id + "/edit",
  newRound: "/dashboard/admin/funding/rounds/new",
  library: "/dashboard/funding/library",
  conditions: (id) => "/dashboard/admin/funding/rounds/" + id + "/conditions",
};
export const numericId = (id) => (typeof id === "string" || Number.isSafeInteger(id)) &&
  /^\d{1,20}$/u.test(id) && !/^0+$/u.test(id) ? String(id) : null;

export function projectTarget(origin, id) {
  return { id, url: new URL(PATH.library + "?programId=" + id, origin).href };
}

export function projectTargetFromUrl(value, origin, base = origin) {
  if (typeof value !== "string" || !value) return null;
  try {
    const url = webUrl(new URL(value, base));
    const ids = url?.searchParams.getAll("programId");
    if (url?.origin === origin && url.pathname === PATH.library && ids.length === 1 && numericId(ids[0])) {
      return projectTarget(origin, ids[0]);
    }
  } catch {
    // The response need not contain a project link.
  }
  return null;
}

export const textControl = (scope, name) => scope.getByRole("textbox", { name, exact: typeof name === "string" });
export const labeled = (scope, name) => scope.getByLabel(name, { exact: typeof name === "string" })
  .or(scope.getByRole("combobox", { name, exact: typeof name === "string" }));
export const button = (scope, name) => scope.getByRole("button", { name, exact: typeof name === "string" });
export const link = (scope, name) => scope.getByRole("link", { name, exact: typeof name === "string" });

export async function visible(locator) {
  return locator.filter({ visible: true }).count();
}

export async function availableDraftSave(page) {
  const closed = page.locator('[data-workflow-status="published"], [data-workflow-status="completed"]');
  const save = button(page, "Zapisz szkic").filter({ visible: true });
  return !await visible(closed) && await save.count() === 1 && !await save.isDisabled();
}

export async function settled(page) {
  await page.waitForLoadState("domcontentloaded");
  await page.locator('[aria-busy="true"]').filter({ visible: true }).first()
    .waitFor({ state: "hidden" });
  await page.getByText(/^(?:Ładowanie|Wczytywanie)(?: danych)?(?:\.{3}|…)?$/iu)
    .filter({ visible: true }).first().waitFor({ state: "hidden" });
}

export async function navigate(page, path, origin) {
  const url = new URL(path, origin);
  if (url.origin !== origin || !url.pathname.startsWith("/dashboard/")) {
    throw new MigrationError("UNEXPECTED_TARGET_URL", "FundPilot navigation left the configured dashboard.");
  }
  let response;
  try {
    response = await page.goto(url.href, { waitUntil: "domcontentloaded" });
  } catch {
    throw new MigrationError("TARGET_NAVIGATION_FAILED", "Could not load the FundPilot dashboard.");
  }
  await settled(page);
  const target = new URL(page.url());
  const login = page.getByRole("heading", { name: /zaloguj|logowanie|sign in/iu });
  if ([401, 403].includes(response?.status()) ||
      !target.pathname.startsWith("/dashboard/") || await visible(login)) {
    throw new MigrationError("AUTH_EXPIRED", "FundPilot denied dashboard access. Renew .auth/fundpilot.json with the documented login command.");
  }
  if (response?.status() === 404 && target.origin === origin && target.pathname === url.pathname) {
    throw new MigrationError("TARGET_NOT_FOUND", "The requested FundPilot record was not found.");
  }
  if (target.origin !== origin || (response && !response.ok())) {
    throw new MigrationError("TARGET_NAVIGATION_FAILED", "Could not load the expected FundPilot page.");
  }
  return target;
}

export function targetUrl(value, page, pattern) {
  const current = webUrl(page.url());
  if (!value || !current) return null;
  try {
    const url = new URL(value, current);
    const match = url.pathname.match(pattern);
    return url.origin === current.origin && numericId(match?.[1])
      ? { id: match[1], url: url.origin + url.pathname } : null;
  } catch {
    return null;
  }
}

export async function readControls(scope, controls) {
  const result = {};
  for (const [key, locate] of Object.entries(controls)) {
    const control = locate(scope);
    if (await visible(control) === 1) result[key] = await control.filter({ visible: true }).inputValue();
  }
  return result;
}

export async function populate(scope, controls, fields) {
  for (const [key, value] of Object.entries(fields)) {
    if (value == null || !Object.hasOwn(controls, key)) continue;
    const field = controls[key](scope).filter({ visible: true });
    if (await field.count() !== 1) {
      throw new MigrationError("FIELD_UNAVAILABLE", "The required FundPilot form control is unavailable: " + key + ".");
    }
    if (await field.inputValue() === String(value)) continue;
    if (await field.isDisabled()) {
      throw new MigrationError("FIELD_UNAVAILABLE", "The required FundPilot form control is read-only: " + key + ".");
    }
    const tag = await field.evaluate((element) => element.tagName);
    if (tag === "SELECT") {
      const options = await selectOptions(field);
      if (!options.some((option) => option.value === String(value) && !option.disabled)) {
        throw new MigrationError("TARGET_OPTION_UNSUPPORTED", "The requested FundPilot option is unavailable: " + key + ".");
      }
      await field.selectOption(String(value));
    } else await field.fill(String(value));
  }
}

export async function selectOptions(locator) {
  return locator.locator("option").evaluateAll((options) => options.map((o) => ({
    value: o.value, label: o.label.trim(),
    operatorId: o.dataset.operatorId ?? o.closest("optgroup")?.dataset.operatorId,
    groupOperatorId: o.closest("optgroup")?.dataset.operatorId,
    code: o.dataset.projectCode,
    members: o.dataset.projectIds,
    disabled: o.disabled || Boolean(o.closest("optgroup")?.disabled),
  })));
}

export async function chooseAll(page, label) {
  const filter = labeled(page, label).filter({ visible: true });
  if (await filter.count() !== 1 || await filter.evaluate((el) => el.tagName) !== "SELECT") return;
  const all = (await selectOptions(filter)).find((option) => !option.disabled &&
    /^(?:all|wszystkie|wszyscy|dowolny)$/iu.test(option.value || option.label));
  if (all && await filter.inputValue() !== all.value) await filter.selectOption(all.value);
}

const nextLabel = /^(?:następna(?: strona)?|przejdź do następnej strony|dalej|next(?: page)?|›|»|>)$/iu;
const previousLabel = /^(?:poprzednia(?: strona)?|wstecz|previous(?: page)?|‹|«|<)$/iu;

async function rowSignature(rows) {
  return rows.evaluateAll((elements) => JSON.stringify(elements.map((row) =>
    [row.getAttribute("aria-label"), row.getAttribute("data-round-id"),
      [...row.querySelectorAll("a[href]")].map((link) => link.getAttribute("href")), row.textContent.trim()])));
}

export async function until(check, message, timeout = 12000) {
  const end = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await pause(120);
  } while (Date.now() < end);
  throw new MigrationError("UI_STATE_UNCONFIRMED", message);
}

export async function catalogue(page, { items, empty, collect, ceiling = 1000 }) {
  // A list is complete only after a populated or explicit empty state and the last page.
  const seen = new Set();
  const results = [];
  for (let index = 0; index < ceiling; index++) {
    await settled(page);
    const row = items().filter({ visible: true });
    const ready = row.first().or(empty.filter({ visible: true }).first()).first();
    await ready.waitFor({ state: "visible" });
    const signature = await rowSignature(row);
    if (seen.has(signature)) throw new MigrationError("INCOMPLETE_LOOKUP", "FundPilot pagination did not advance.");
    seen.add(signature);
    const size = await row.count();
    for (let i = 0; i < size; i++) results.push(await collect(row.nth(i)));
    const next = button(page, nextLabel).or(link(page, nextLabel)).filter({ visible: true });
    if (await next.count() > 1) throw new MigrationError("INCOMPLETE_LOOKUP", "Several possible next-page controls were found.");
    if (!await next.count()) {
      // aria-current="page" also marks the main sidebar link and the active
      // "Operatorzy" tab. Neither proves that the list is paginated.
      // Only treat explicit pagination containers or numbered page controls
      // as evidence of an unconfirmed final page.
      const pagination = page.locator([
        'nav[aria-label*="pagin" i]',
        'nav[aria-label*="stron" i]',
        '[role="navigation"][aria-label*="pagin" i]',
        '[role="navigation"][aria-label*="stron" i]',
        '[data-testid*="pagin" i]',
        '[class~="pagination"]',
      ].join(", ")).filter({ visible: true });
      const numericCurrentPage = page.locator('[aria-current="page"]')
        .filter({ hasText: /^\s*\d+\s*$/u, visible: true });
      const previous = button(page, previousLabel).or(link(page, previousLabel));
      if (await visible(previous) || await pagination.count() || await numericCurrentPage.count()) {
        throw new MigrationError("INCOMPLETE_LOOKUP", "FundPilot exposes pagination with no confirmed final page.");
      }
      return uniqueTargets(results);
    }
    if (await next.isDisabled() || await next.getAttribute("aria-disabled") === "true") {
      return uniqueTargets(results);
    }
    await next.click();
    await settled(page);
    await until(async () => await rowSignature(row) !== signature,
      "The next FundPilot page did not show different results.");
  }
  throw new MigrationError("INCOMPLETE_LOOKUP", "The FundPilot list exceeded the supported pagination limit.");
}

function uniqueTargets(records) {
  const unique = new Map();
  for (const record of records) {
    if (!record?.id) throw new MigrationError("INCOMPLETE_LOOKUP", "A result has no confirmed FundPilot identity.");
    unique.set(record.id, record);
  }
  return [...unique.values()];
}
