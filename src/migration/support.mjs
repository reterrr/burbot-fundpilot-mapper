import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";

export const supplied = (value) => value !== null && value !== undefined && value !== "";
export const normalized = (value) => String(value ?? "").normalize("NFKC").trim()
  .replace(/\s+/gu, " ").toLocaleLowerCase("pl-PL");

export function canonicalJson(value) {
  return JSON.stringify(value, (_, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]))
    : item);
}

export const sha256 = (value) => createHash("sha256").update(value).digest("hex");
export const fingerprint = (value) => sha256(canonicalJson(value));

export function webUrl(value) {
  try {
    const url = new URL(value);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url;
  } catch {
    // Invalid and omitted values are both handled by the caller.
  }
  return null;
}

export function comparableUrl(value) {
  const url = webUrl(value) ?? (typeof value === "string" && /^[\w.-]+\.[\w.-]+(?:\/|$)/u.test(value)
    ? webUrl("https://" + value) : null);
  if (!url) return "";
  return url.host.toLowerCase().replace(/^www\./u, "") + url.pathname.replace(/\/$/u, "") + url.search;
}

export class MigrationError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function diagnostic(error, fallback = "A FundPilot operation could not be confirmed.") {
  return error instanceof MigrationError
    ? { code: error.code, message: error.message }
    : { code: "OPERATION_FAILED", message: fallback };
}

export async function writePrivate(path, content) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + "." + randomUUID() + ".tmp";
  const file = await open(temp, "wx", 0o600);
  try {
    try {
      await file.writeFile(content);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}
