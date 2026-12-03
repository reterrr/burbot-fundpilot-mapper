import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { diagnostic, MigrationError, webUrl } from "../migration/support.mjs";
import { findExistingOperator, findExistingOperatorProject, findExistingRecruitment, findExistingSharedProject,
  identityLists, operatorControls, operatorPattern, roundControls, roundPattern } from "./identities.mjs";
import { inspectDetail, linkRoundProject, writeDetail } from "./details.mjs";
import { PATH, button, labeled, navigate, populate, settled, targetUrl, textControl } from "./page.mjs";

const reads = new Set(["GET", "HEAD", "OPTIONS"]);
const writable = (url) => url.pathname.startsWith("/api/") ||
  url.pathname.startsWith("/dashboard/admin/funding") ||
  url.pathname.startsWith("/dashboard/funding/library");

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

export async function connectFundPilot({ baseUrl, authPath, readOnly, browserOptions = {} }) {
  const state = await storageState(authPath);
  const target = webUrl(baseUrl);
  if (!target || target.pathname !== "/" || target.search || target.hash) {
    throw new MigrationError("INVALID_TARGET", "Set FUNDPILOT_URL to the FundPilot origin.");
  }
  let browser;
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
    const remote = new FundPilot(context, page, target.origin, readOnly);
    await remote.enableRequestGuard();
    await navigate(page, PATH.operators, target.origin);
    try {
      await textControl(page, "Szukaj operatorów").waitFor();
    } catch {
      throw new MigrationError("AUTH_OR_UI_UNAVAILABLE", "The saved session must open the FundPilot operator administration page. Check its permissions or renew .auth/fundpilot.json.");
    }
    return { remote, close: () => browser.close() };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

export class FundPilot {
  constructor(context, page, origin, readOnly) {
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
      const load = () => pointer ? identityLists[kind](this.page, pointer, this.origin) : identityLists[kind](this.page, this.origin);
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

  async submit(control, before) {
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
      const [response] = await Promise.all([
        this.page.waitForResponse((response) => {
          const url = new URL(response.url());
          return !reads.has(response.request().method()) && url.origin === this.origin && writable(url);
        }, { timeout: 20_000 }),
        control.click(),
      ]);
      if (response.status() < 200 || response.status() >= 400) {
        throw new MigrationError("SAVE_REJECTED", "FundPilot did not accept the write. Review the saved draft and its checkpoint.");
      }
      // A fetch can trigger a document navigation that discards its response body.
      // Confirmation comes from reopening the record after the accepted response.
      await settled(this.page);
    } finally {
      this.submitting = false;
    }
  }

  async lookup(request, entry) {
    const { operation, payload, context } = request;
    const { page, origin } = this;
    const mapped = entry?.target;
    try {
      if (operation.entityType === "OPERATOR") {
        return findExistingOperator(page, payload, { origin, mapped, manualId: request.operatorOverride,
          ...this.identityOptions("listOperators", "readOperator") });
      }
      if (operation.entityType === "OPERATOR_PROJECT") {
        return findExistingOperatorProject(page, { ...payload, code: operation.payload.code },
          context.operator?.id, { origin, mapped, operator: context.operator, otherMapped: request.otherProjectMapped,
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

  async write(request, { lookup, before, observed }) {
    const { operation, payload, context } = request;
    const { page, origin } = this;
    const submit = (control) => this.submit(control, before);
    if (operation.entityType === "OPERATOR") {
      await navigate(page, PATH.newOperator, origin);
      await operatorControls.name(page).waitFor();
      await populate(page, operatorControls, payload);
      await submit(button(page, "Zapisz operatora"));
      const target = targetUrl(page.url(), page, operatorPattern);
      if (target) await observed({ ...target, scope: "", owned: true });
    } else if (operation.entityType === "OPERATOR_PROJECT") {
      await navigate(page, PATH.library, origin);
      await page.getByText("Dodaj projekt operatora", { exact: true }).click();
      const operator = labeled(page, "Operator finansujący").filter({ visible: true });
      const name = textControl(page, "Nazwa projektu operatora");
      await name.waitFor();
      await populate(page, { operator: () => operator, name: () => name },
        { operator: context.operator.id, name: payload.name });
      await submit(button(page, "Dodaj projekt"));
    } else if (operation.entityType === "RECRUITMENT") {
      let target = lookup.canContinue ? lookup.target : null;
      if (!target) {
        await navigate(page, PATH.newRound, origin);
        await roundControls.name(page).waitFor();
        await populate(page, roundControls, { operatorId: context.operator.id, name: payload.name,
          official: payload.official });
        await submit(button(page, "Utwórz szkic i uzupełnij dane"));
        const pointer = targetUrl(page.url(), page, roundPattern);
        const result = await findExistingRecruitment(page, payload, context.operator.id, {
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
      await writeDetail(page, request, origin, submit);
    }
  }
}
