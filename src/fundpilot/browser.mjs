import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { diagnostic, MigrationError, normalized, webUrl } from "../migration/support.mjs";
import { findExistingOperator, findExistingOperatorProject, findExistingRecruitment, findExistingSharedProject,
  identityLists, inspectProjectOwner, operatorControls, operatorPattern, projectOptions, roundControls, roundPattern } from "./identities.mjs";
import { inspectDetail, linkRoundProject, updateRound, writeDetail } from "./details.mjs";
import { findMappedIdentity } from "./map-identities.mjs";
import { PATH, button, labeled, navigate, numericId, populate, projectTarget, projectTargetFromUrl,
  settled, targetUrl, textControl } from "./page.mjs";

const reads = new Set(["GET", "HEAD", "OPTIONS"]);
const rejected = new Set([400, 401, 403, 405, 413, 415, 422]);
const writable = (url) => url.pathname.startsWith("/api/") ||
  url.pathname.startsWith("/dashboard/admin/funding") ||
  url.pathname.startsWith("/dashboard/funding/library");

async function responseJson(response) {
  if (!/^application\/json(?:\s*;|$)/iu.test(response.headers()["content-type"] ?? "")) return null;
  return response.json().catch(() => null);
}

async function observeProjectResponse(response, origin, name, observe) {
  const location = projectTargetFromUrl(response.headers().location, origin, response.url());
  if (location) await observe(location, { kind: "CREATE_LOCATION", created: response.status() === 201 });
  const body = await responseJson(response);
  const redirect = projectTargetFromUrl(body?.redirect, origin);
  if (redirect && redirect.id !== location?.id) await observe(redirect, { kind: "CREATE_REDIRECT" });
  // Interpret a JSON resource only when the response identifies the project
  // via a project URL and the body identifies the submitted project by name.
  const id = numericId(body?.id);
  const operatorId = numericId(body?.operatorId);
  if (response.ok() && (location || redirect) && id && operatorId &&
      typeof body.name === "string" && normalized(body.name) === normalized(name)) {
    await observe(projectTarget(origin, id), { kind: "CREATE_RESPONSE", operatorId, created: response.status() === 201 });
  }
}

export async function storageState(path) {
  try {
    const state = JSON.parse(await readFile(path, "utf8"));
    if (!Array.isArray(state.cookies) || !Array.isArray(state.origins) ||
        !state.cookies.length && !state.origins.length) throw new Error();
    return state;
  } catch {
    throw new MigrationError("AUTH_REQUIRED", "Save an authenticated Playwright session as .auth/fundpilot.json. See the README login command.");
  }
}

export async function connectFundPilot({ baseUrl, authPath, readOnly, browserOptions = {},
  checkOperatorPage = true, onProgress = () => {} }) {
  const state = await storageState(authPath);
  const target = webUrl(baseUrl);
  if (!target || target.pathname !== "/" || target.search || target.hash) {
    throw new MigrationError("INVALID_TARGET", "Set FUNDPILOT_URL to the FundPilot origin.");
  }
  let browser;
  onProgress({ phase: "browser", action: "LAUNCH", headless: browserOptions.headless !== false });
  try {
    browser = await chromium.launch(browserOptions);
  } catch {
    throw new MigrationError("BROWSER_UNAVAILABLE", "Chromium could not start. Use the matched Docker image or install the pinned Playwright browser.");
  }
  try {
    const context = await browser.newContext({ storageState: state, serviceWorkers: "block",
      locale: "pl-PL", timezoneId: "Europe/Warsaw" });
    const page = await context.newPage();
    page.setDefaultTimeout(9_000);
    page.setDefaultNavigationTimeout(20_000);
    const remote = new FundPilot(context, page, target.origin, readOnly, onProgress);
    onProgress({ phase: "browser", action: "SESSION_READY", status: readOnly ? "READ_ONLY" : "WRITE_ENABLED" });
    await remote.enableRequestGuard();
    if (checkOperatorPage) {
      await navigate(page, PATH.operators, target.origin);
      try {
        await textControl(page, "Szukaj operatorów").waitFor();
      } catch {
        throw new MigrationError("AUTH_OR_UI_UNAVAILABLE", "The saved session must open the FundPilot operator administration page. Check its permissions or renew .auth/fundpilot.json.");
      }
    }
    return { remote, close: () => browser.close() };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

export async function inspectFundPilotProject({ baseUrl, authPath, projectId, headed, onProgress = () => {} }) {
  const { remote, close } = await connectFundPilot({ baseUrl, authPath, readOnly: true, checkOperatorPage: false,
    browserOptions: { headless: !headed }, onProgress });
  try {
    return await inspectProjectOwner(remote.page, projectId, remote.origin);
  } finally {
    await close();
  }
}

export async function inspectFundPilotRecruitments({ baseUrl, authPath, headed, onProgress = () => {} }) {
  const { remote, close } = await connectFundPilot({ baseUrl, authPath, readOnly: true,
    checkOperatorPage: false, browserOptions: { headless: !headed }, onProgress });
  let stage = "START";
  let diagnostics = null;
  try {
    const rows = await identityLists.listRecruitments(remote.page, remote.origin,
      { onStep: (next, summary) => {
        stage = next;
        diagnostics = summary ?? null;
        onProgress({ phase: "catalogue", action: next, ...(summary ?? {}) });
      } });
    return { version: 1, result: "RECRUITMENT_CATALOGUE_CONFIRMED", total: rows.length };
  } catch (error) {
    // Never persist raw Playwright errors: they can contain app text and URLs.
    const errorType = error instanceof MigrationError ? error.code :
      error?.name === "TimeoutError" ? "PLAYWRIGHT_TIMEOUT" :
      error instanceof TypeError ? "TYPE_ERROR" : "UNEXPECTED_BROWSER_ERROR";
    return { version: 1, result: "RECRUITMENT_CATALOGUE_FAILED", stage, errorType,
      ...(diagnostics && { diagnostics }) };
  } finally {
    await close();
  }
}

export class FundPilot {
  constructor(context, page, origin, readOnly, onProgress = () => {}) {
    this.onProgress = onProgress;
    this.context = context;
    this.page = page;
    this.origin = origin;
    this.readOnly = readOnly;
    this.submitting = false;
    this.discovery = new Map();
  }

  beginWrites() {
    this.discovery = null;
  }

  identityOptions(list, read) {
    const snapshot = (kind, pointer) => {
      const load = () => pointer ? identityLists[kind](this.page, pointer, this.origin) :
        kind === "listRecruitments" ?
          identityLists[kind](this.page, this.origin, { onStep: (action, summary) =>
            this.onProgress({ phase: "catalogue", action, ...(summary ?? {}) }) }) :
          identityLists[kind](this.page, this.origin);
      if (!this.discovery) return load();
      const key = JSON.stringify([kind, pointer?.id]);
      if (!this.discovery.has(key)) this.discovery.set(key, load());
      return this.discovery.get(key);
    };
    return { list: () => snapshot(list), read: (pointer) => snapshot(read, pointer) };
  }

  async enableRequestGuard() {
    await this.context.route("**/*", (route) => {
      const request = route.request();
      if (reads.has(request.method())) return route.continue();
      const url = new URL(request.url());
      if (!this.readOnly && this.submitting && url.origin === this.origin && writable(url)) {
        return route.continue();
      }
      return route.abort("blockedbyclient");
    });
  }

  async submit(control, before, onResponse) {
    if (this.readOnly) throw new MigrationError("READ_ONLY", "This run cannot submit FundPilot forms.");
    await control.waitFor();
    if (await control.count() !== 1 || await control.isDisabled()) {
      throw new MigrationError("SAVE_UNAVAILABLE", "The FundPilot draft save action is missing or disabled.");
    }
    if (await control.evaluate((element) => element.form?.matches(":invalid") ?? false)) {
      throw new MigrationError("FORM_INVALID", "FundPilot requires additional values or rejected a form value.");
    }
    await before();
    this.submitting = true;
    try {
      const receive = this.page.waitForResponse((response) => {
        const url = new URL(response.url());
        return !reads.has(response.request().method()) && url.origin === this.origin && writable(url);
      }, { timeout: 20_000 }).then(async (response) => {
        if (response.status() < 200 || response.status() >= 400) {
          if (rejected.has(response.status())) {
            throw new MigrationError("WRITE_REJECTED", "FundPilot rejected the draft write (HTTP " + response.status() + ").");
          }
          throw new MigrationError("WRITE_OUTCOME_UNKNOWN", "FundPilot returned HTTP " + response.status() +
            " and the draft write may have reached the server.");
        }
        await onResponse?.(response);
      });
      const [response, click] = await Promise.allSettled([receive, control.click()]);
      if (response.status === "rejected") throw response.reason;
      if (click.status === "rejected") throw click.reason;
      await settled(this.page);
    } finally {
      this.submitting = false;
    }
  }

  async lookup(request, entry) {
    const { operation } = request;
    const key = operation.sourceRowKey ?? operation.sourceObjectId;
    this.onProgress({ phase: "lookup", action: "START", entityType: operation.entityType, key });
    const result = await this.lookupInternal(request, entry);
    this.onProgress({ phase: "lookup", action: "DONE", entityType: operation.entityType, key,
      status: result?.status, targetId: result?.target?.id, code: result?.problem?.code });
    return result;
  }

  async lookupInternal(request, entry) {
    const { operation, payload, context } = request;
    const { page, origin } = this;
    const mapped = entry?.target;
    try {
      if (request.mapMode) {
        const identity = {
          OPERATOR: ["listOperators", "readOperator"],
          OPERATOR_PROJECT: ["libraryEntries", "readProjectOwnership"],
          RECRUITMENT: ["listRecruitments", "readRound"],
        }[operation.entityType];
        if (identity) return findMappedIdentity(request, entry, { origin, ...this.identityOptions(...identity) });
      }
      if (operation.entityType === "OPERATOR") {
        return findExistingOperator(page, payload, { origin, mapped, manualId: request.operatorOverride,
          ...this.identityOptions("listOperators", "readOperator") });
      }
      if (operation.entityType === "OPERATOR_PROJECT") {
        return findExistingOperatorProject(page, { ...payload, code: operation.payload.code },
          context.operator?.id, { origin, mapped, pending: Boolean(entry?.pending),
            writeEvidence: entry?.projectWrite?.evidence, confirmation: entry?.projectConfirmation,
            manual: request.projectOverride, otherMapped: request.otherProjectMapped,
            ...this.identityOptions("libraryEntries", "readProjectOwnership") });
      }
      if (operation.entityType === "SHARED_PROJECT_RELATIONSHIP") {
        return findExistingSharedProject(page, payload, { origin, members: context.parents.map((p) => p.target.id) });
      }
      if (operation.entityType === "RECRUITMENT") {
        return findExistingRecruitment(page, payload, context.operator?.id, {
          origin, mapped, pending: Boolean(entry?.pending), project: context.project,
          ...this.identityOptions("listRecruitments", "readRound"),
        });
      }
      return await inspectDetail(page, request, entry, origin);
    } catch (error) {
      return { status: "LOOKUP_FAILED", problem: diagnostic(error, "The FundPilot page did not expose a complete result.") };
    }
  }

  async write(request, { lookup, entry, before, observed }) {
    const { operation, payload, context } = request;
    const { page, origin } = this;
    const submit = (control) => this.submit(control, before);
    if (operation.entityType === "OPERATOR") {
      const existing = request.mapMode && lookup.status === "FOUND_EXACT" ? lookup.target : null;
      const path = existing ? PATH.editOperator(existing.id) : PATH.newOperator;
      const url = await navigate(page, path, origin);
      if (existing && url.pathname.match(operatorPattern)?.[1] !== existing.id) {
        throw new MigrationError("OPERATOR_IDENTITY_UNCONFIRMED", "The saved operator editor changed before submission.");
      }
      await operatorControls.name(page).waitFor();
      if (existing && normalized(await operatorControls.name(page).inputValue()) !== normalized(existing.name)) {
        throw new MigrationError("OPERATOR_IDENTITY_UNCONFIRMED", "The saved operator changed before submission.");
      }
      const fields = existing ? Object.fromEntries(lookup.differences
        .filter((field) => !lookup.unsupportedUpdate?.includes(field)).map((field) => [field, payload[field]])) : payload;
      await populate(page, operatorControls, fields);
      await submit(button(page, "Zapisz operatora"));
      const target = targetUrl(page.url(), page, operatorPattern);
      if (!existing && target) await observed({ ...target, scope: "", owned: true });
    } else if (operation.entityType === "OPERATOR_PROJECT") {
      await navigate(page, PATH.library, origin);
      const entries = await projectOptions(page);
      const priorIds = new Set(lookup.existingIds ?? []);
      if (entries.some(({ label, value }) => normalized(label) === normalized(payload.name) && !priorIds.has(value))) {
        throw new MigrationError("PROJECT_IDENTITY_UNCONFIRMED", "The project catalogue changed before submission. Run discovery again.");
      }
      const knownIds = new Set(entries.map(({ value }) => value));
      let captured = false;
      const observe = async (target, evidence) => {
        if (!target || knownIds.has(target.id)) return;
        await observed({ ...target, scope: context.operator.id }, { ...evidence, projectId: target.id });
        captured = true;
      };
      await page.getByText("Dodaj projekt operatora", { exact: true }).click();
      const operator = labeled(page, "Operator finansujący").filter({ visible: true });
      const name = textControl(page, "Nazwa projektu operatora");
      await name.waitFor();
      await populate(page, { operator: () => operator, name: () => name },
        { operator: context.operator.id, name: payload.name });
      await this.submit(button(page, "Dodaj projekt"), before,
        (response) => observeProjectResponse(response, origin, payload.name, observe));
      if (!captured) await observe(projectTargetFromUrl(page.url(), origin), { kind: "CREATE_NAVIGATION" });
    } else if (operation.entityType === "RECRUITMENT") {
      if (request.mapMode && lookup.status === "FOUND_EXACT") return updateRound(page, lookup, request, origin, submit);
      let target = lookup.canContinue ? lookup.target : null;
      if (!target) {
        await navigate(page, PATH.newRound, origin);
        await roundControls.name(page).waitFor();
        await populate(page, roundControls, { operatorId: context.operator.id, name: payload.name,
          official: payload.official });
        let pointer;
        const observeRound = async (href) => {
          const observedRound = targetUrl(href, page, roundPattern);
          if (!observedRound) return;
          if (pointer && pointer.id !== observedRound.id) {
            throw new MigrationError("ROUND_CREATE_UNCONFIRMED", "FundPilot returned different IDs for the new recruitment draft.");
          }
          if (!pointer) {
            pointer = observedRound;
            await observed({ ...pointer, scope: context.operator.id });
          }
        };
        await this.submit(button(page, "Utwórz szkic i uzupełnij dane"), before, async (response) => {
          await observeRound(response.headers().location);
          await observeRound((await responseJson(response))?.redirect);
        });
        await observeRound(page.url());
        const result = request.mapMode ? await this.lookupInternal(request, {
          ...entry, ...(pointer && { target: { ...pointer, scope: context.operator.id } }),
          pending: { existingIds: lookup.existingIds },
        }) : await findExistingRecruitment(page, payload, context.operator.id, {
          origin, pending: true, project: context.project, mapped: pointer,
        });
        if (result.status !== "FOUND_EXACT" || result.differences.some((field) => field !== "projectId")) {
          throw new MigrationError("ROUND_CREATE_UNCONFIRMED", "The new recruitment draft could not be tied to the selected operator and source identity.");
        }
        target = result.target;
        await observed({ ...target, owned: true });
      }
      await linkRoundProject(page, target, request, origin, submit);
    } else {
      await writeDetail(page, request, origin, submit, lookup);
    }
  }
}
