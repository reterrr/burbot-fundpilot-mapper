import { MigrationError, webUrl } from "../migration/support.mjs";

const defaultOrigin = "http://127.0.0.1:8765";
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
const filePath = /^\/files\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/[^/]+$/iu;

async function readJson(response, limit) {
  try {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > limit) return null;
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

export class BurbotApi {
  constructor({ url = defaultOrigin, token } = {}) {
    this.origin = webUrl(url);
    if (!this.origin || !loopback.has(this.origin.hostname) || this.origin.pathname !== "/" ||
        this.origin.search || this.origin.hash) {
      throw new MigrationError("INVALID_BURBOT_ORIGIN", "Set BURBOT_MAPPER_URL to the loopback origin of the Burbot DB service.");
    }
    this.token = token;
  }

  localFileId(value) {
    const url = webUrl(value);
    if (!url || url.protocol !== "http:" || !loopback.has(url.hostname) || url.search || url.hash ||
        (url.port !== "8765" && url.port !== this.origin.port)) return null;
    return filePath.exec(url.pathname)?.[1].toLowerCase() ?? null;
  }

  async request(path, { body, signal = AbortSignal.timeout(10_000) } = {}) {
    if (!this.token) throw new MigrationError("BURBOT_TOKEN_REQUIRED", "Set the same BURBOT_MAPPER_TOKEN on the mapper and Burbot DB service.");
    let response;
    try {
      response = await fetch(new URL("/api/mapper/" + path, this.origin), {
        method: body ? "POST" : "GET", redirect: "manual", signal,
        headers: { Authorization: `Bearer ${this.token}`, ...(body && { "Content-Type": "application/json" }) },
        ...(body && { body: JSON.stringify(body) }),
      });
    } catch {
      if (signal.aborted) throw new MigrationError("BURBOT_TIMEOUT", "The Burbot DB service did not respond before the timeout.");
      const problem = new MigrationError("BURBOT_UNREACHABLE", "Start the Burbot DB service and check loopback connectivity and BURBOT_MAPPER_URL.");
      problem.retryable = true;
      throw problem;
    }
    if (!response.ok) {
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new MigrationError("BURBOT_REDIRECT", "The local Burbot integration returned an unexpected redirect.");
      }
      const known = {
        401: ["BURBOT_AUTH_REQUIRED", "The Burbot DB service rejected the mapper token."],
        403: ["BURBOT_FORBIDDEN", "Use the mapper from a loopback connection to the Burbot DB service."],
        404: ["BURBOT_RECORD_UNAVAILABLE", "The referenced record or mapper API is missing. Check the Burbot service version and workspace."],
        409: ["BURBOT_WORKSPACE_CONFLICT", "The export fingerprint or revision differs from this workspace. Export the selection with its dependencies again."],
        503: ["BURBOT_BUSY", "The Burbot file service is busy. Retry when there are fewer active migrations."],
      }[response.status];
      let details;
      if (response.status === 404) {
        details = (await readJson(response, 4096))?.error?.code;
      } else await response.body?.cancel();
      const [code, message] = details === "BURBOT_FILE_NOT_FOUND"
        ? [details, "The referenced SQLite file is missing from this Burbot workspace."]
        : details === "BURBOT_MAPPER_DISABLED"
          ? [details, "Set BURBOT_MAPPER_TOKEN on the Burbot DB service to enable mapper access."]
          : known ?? ["BURBOT_READ_FAILED", `The Burbot DB service returned HTTP ${response.status}.`];
      const error = new MigrationError(code, message);
      error.retryable = [408, 429, 500, 502, 503, 504].includes(response.status);
      throw error;
    }
    return response;
  }

  file(id, signal) {
    if (!filePath.test(`/files/${id}/file`)) throw new MigrationError("BURBOT_INVALID_FILE", "The local file URL has no valid SQLite file ID.");
    return this.request(`files/${id}`, { signal });
  }

  async dependencies(workspace, references) {
    const response = await this.request("dependencies", { body: { workspace, references } });
    const data = await readJson(response, 4 * 1024 * 1024);
    if (!Array.isArray(data?.objects) || !Array.isArray(data.problems)) {
      throw new MigrationError("BURBOT_INVALID_RESPONSE", "The local service did not return a valid dependency response.");
    }
    return data;
  }
}
