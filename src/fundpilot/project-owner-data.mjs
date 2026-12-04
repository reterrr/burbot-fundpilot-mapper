import { setTimeout as pause } from "node:timers/promises";
import { numericId, projectTargetFromUrl } from "./page.mjs";

const bodyLimit = 8 * 1024 * 1024;
const resourceNames = /^(?:selected|current|saved)?(?:funding|operator)?(?:project|program)s?$/u;
const projectIdKeys = /^(?:(?:funding|operator))?(?:project|program)id$/u;
// FundPilot's saved programs[] records use institutionId for the owning operator.
const operatorKeys = /^(?:(?:funding|owner))?operator(?:id)?$|^institutionid$/u;
const unsafeContext = /auth|cookie|credential|secret|token|password|session|filter|default|draft|form|input|mutation|create|^new|preview|searchparams/u;
const words = new Set(("api dashboard admin funding library projects project programs program operator operators " +
  "owner owners ownership institution institutions current selected saved funding fund pilot record records data attributes " +
  "relationship relationships props page initial state result results items nodes edges node detail details " +
  "round rounds recruitment recruitments id url href public private internal rest type typename code rows").split(" "));

const keyName = (name) => name.replace(/[_-]/gu, "").toLowerCase();
const safeName = (name) => name.length <= 48 && name.replace(/([a-z])([A-Z])/gu, "$1-$2")
  .toLowerCase().split(/[-_]+/u).every((part) => words.has(part) || /^v\d{1,2}$/u.test(part));

function endpointPath(url, projectId) {
  return url.pathname.split("/").map((part) => {
    if (!part || part === projectId || safeName(part)) return part;
    return numericId(part) ? ":id" : ":segment";
  }).join("/");
}

const childPath = (path, key) => safeName(key) ? path + "." + key : path + ".[field]";

function isProjectResource(url, id) {
  const parts = url.pathname.split("/").filter(Boolean);
  return parts.at(-1) === id && resourceNames.test(keyName(parts.at(-2) ?? ""));
}

function inspectRecord(record, path, { typed, endpoint, excluded }, projectId, source) {
  const declaredType = record.__typename ?? record.type;
  const typedRecord = typeof declaredType === "string" && resourceNames.test(keyName(declaredType));
  const otherType = typeof declaredType === "string" && /recruitment|round|operator$/u.test(keyName(declaredType));
  const savedResource = (typed || endpoint || typedRecord) && !otherType && !excluded;
  const ids = [];
  const operators = [];
  for (const [field, value] of Object.entries(record)) {
    const key = keyName(field);
    if (key === "id" || projectIdKeys.test(key)) {
      const id = numericId(value);
      if (id) ids.push({ id, path: childPath(path, field), own: key === "id" });
    }
    if (operatorKeys.test(key)) {
      const id = numericId(key.endsWith("id") ? value : value?.id);
      if (id) operators.push({ id, path: childPath(path, field) + (key.endsWith("id") ? "" : ".id") });
    }
  }
  const match = ids.find(({ id, own }) => id === projectId && own) ?? ids.find(({ id }) => id === projectId);
  if (!match) return [];
  const authoritative = savedResource && ids.every(({ id }) => id === projectId);
  return operators.map(({ id, path: operatorFieldPath }) => ({
    ...source, projectId, operatorId: id, projectFieldPath: match.path, operatorFieldPath, authoritative,
  }));
}

// Only an explicitly typed saved project record can supply authoritative IDs.
// Similar fields in form data or in other records are diagnostic observations.
export function projectAssociations(value, { projectId, url, kind, path = "$" }) {
  const source = { kind, endpointPath: endpointPath(url, projectId) };
  const excluded = url.pathname.split("/").some((part) => unsafeContext.test(keyName(part)));
  const stack = [{ value, path, typed: false, endpoint: isProjectResource(url, projectId), excluded, depth: 0 }];
  const results = [];
  let visited = 0;
  while (stack.length && results.length < 50 && visited++ < 25_000) {
    const item = stack.pop();
    const { value, path, typed, endpoint, excluded, depth } = item;
    if (!value || typeof value !== "object" || depth > 40) continue;
    if (Array.isArray(value)) {
      for (let index = Math.min(value.length, 2500) - 1; index >= 0; index--) {
        stack.push({ value: value[index], path: path + "[" + index + "]", typed, endpoint: false, excluded, depth: depth + 1 });
      }
      continue;
    }
    results.push(...inspectRecord(value, path, item, projectId, source));
    for (const [field, child] of Object.entries(value)) {
      if (!child || typeof child !== "object") continue;
      const key = keyName(field);
      if (/auth|cookie|credential|secret|token|password|session/u.test(key)) continue;
      stack.push({ value: child, path: childPath(path, field), typed: resourceNames.test(key),
        endpoint: endpoint && ["data", "record", "result"].includes(key),
        excluded: excluded || unsafeContext.test(key), depth: depth + 1 });
    }
  }
  return results;
}

export function flightDocuments(stream) {
  const bytes = Buffer.isBuffer(stream) ? stream : Buffer.from(stream);
  const documents = [];
  let start = 0;
  while (start < bytes.length) {
    const colon = bytes.indexOf(58, start);
    if (colon < start || colon - start > 12) break;
    const id = bytes.toString("ascii", start, colon);
    if (!/^[0-9a-f]*$/u.test(id)) break;
    const tag = String.fromCharCode(bytes[colon + 1]);
    // Text and binary rows are byte-length framed. A newline inside one of
    // those rows must never be treated as the start of a model row.
    if ("TAOoUSsLlGgMmV".includes(tag)) {
      const comma = bytes.indexOf(44, colon + 2);
      if (comma < colon + 2 || comma - colon > 10) break;
      const length = bytes.toString("ascii", colon + 2, comma);
      if (!/^[0-9a-f]+$/u.test(length)) break;
      start = comma + 1 + Number.parseInt(length, 16);
      continue;
    }
    const newline = bytes.indexOf(10, colon + 1);
    if (newline < 0) break;
    if (id && (tag === "[" || tag === "{")) {
      documents.push(...jsonDocument(bytes.toString("utf8", colon + 1, newline), "$.rows[" + id + "]"));
    }
    start = newline + 1;
  }
  return documents;
}

function jsonDocument(text, path) {
  try {
    return [{ value: JSON.parse(text), path }];
  } catch {
    return [];
  }
}

async function htmlDocuments(page, html) {
  const scripts = await page.evaluate((source) => {
    const template = document.createElement("template");
    template.innerHTML = source;
    return [...template.content.querySelectorAll("script:not([src])")]
      .filter((script) => !script.closest("form"))
      .map(({ type, textContent }) => ({ type, text: textContent }));
  }, html);
  const documents = [];
  const flight = [];
  for (const [index, { type, text }] of scripts.entries()) {
    if (type === "application/json" || type === "application/ld+json") {
      documents.push(...jsonDocument(text, "$.scripts[" + index + "]"));
      continue;
    }
    // The deployed sign-in page uses Next.js inline Flight pushes. Parse the
    // JSON arguments as data and leave executable script content untouched.
    const chunk = /^\s*self\.__next_f\.push\((\[[\s\S]*\])\);?\s*$/u.exec(text);
    if (!chunk) continue;
    const [{ value } = {}] = jsonDocument(chunk[1], "$");
    if (value?.[0] === 1 && typeof value[1] === "string") flight.push(value[1]);
  }
  return [...documents, ...flightDocuments(flight.join(""))];
}

function responseType(response, url, origin, projectId) {
  const type = response.headers()["content-type"]?.split(";")[0].trim().toLowerCase();
  if (type === "application/json" || type?.endsWith("+json")) return "SERVER_PROJECT_JSON";
  if (type === "text/x-component") return "SERVER_PROJECT_FLIGHT";
  if (type === "text/html" && response.request().isNavigationRequest() &&
      projectTargetFromUrl(url.href, origin)?.id === projectId) return "SERVER_RENDERED_PROJECT";
  return null;
}

// Follow responses the project page actually requests. This performs no
// endpoint probing and retains only sanitized observations from read methods.
export function observeProjectData(page, projectId, origin) {
  const requests = new Set();
  const responses = [];
  let activity = Date.now();
  const onRequest = (request) => {
    if (request.method() !== "GET" || new URL(request.url()).origin !== origin ||
        !["document", "xhr", "fetch"].includes(request.resourceType())) return;
    try {
      if (request.frame() !== page.mainFrame()) return;
    } catch {
      // Some browser-initiated requests do not have a document frame.
      return;
    }
    if (!request.isNavigationRequest() && projectTargetFromUrl(page.url(), origin)?.id !== projectId) return;
    requests.add(request);
    activity = Date.now();
  };
  const onResponse = (response) => {
    if (!requests.delete(response.request()) || responses.length >= 32) return;
    const url = new URL(response.url());
    const kind = responseType(response, url, origin, projectId);
    if (!kind || url.origin !== origin || !response.ok()) return;
    activity = Date.now();
    const summary = { endpointPath: endpointPath(url, projectId), kind, status: response.status(), inspected: false };
    const task = (async () => {
      if (Number(response.headers()["content-length"]) > bodyLimit) return [];
      const body = await response.body();
      if (body.length > bodyLimit) return [];
      const documents = kind === "SERVER_RENDERED_PROJECT" ? await htmlDocuments(page, body.toString("utf8")) :
        kind === "SERVER_PROJECT_FLIGHT" ? flightDocuments(body) : jsonDocument(body.toString("utf8"), "$");
      summary.inspected = true;
      return documents.flatMap(({ value, path }) => projectAssociations(value, { projectId, url, kind, path })).slice(0, 100);
    })().catch(() => []);
    responses.push({ summary, task });
  };
  const onFailure = (request) => requests.delete(request);
  page.on("request", onRequest);
  page.on("response", onResponse);
  page.on("requestfailed", onFailure);
  const close = () => {
    page.off("request", onRequest);
    page.off("response", onResponse);
    page.off("requestfailed", onFailure);
  };
  return {
    close,
    async finish() {
      const quiet = 750;
      const end = Date.now() + 3000;
      while (Date.now() < end && (requests.size || Date.now() - activity < quiet)) await pause(50);
      close();
      const observed = [];
      const tasks = responses.map(async ({ task }) => observed.push(...await task));
      const timeout = new AbortController();
      await Promise.race([Promise.all(tasks), pause(2000, undefined, { signal: timeout.signal })]);
      timeout.abort();
      return {
        evidence: observed.filter(({ authoritative }) => authoritative),
        observations: observed.filter(({ authoritative }) => !authoritative),
        responses: responses.map(({ summary }) => ({ ...summary })),
      };
    },
  };
}
