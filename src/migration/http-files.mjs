import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { setTimeout as pause } from "node:timers/promises";
import { MigrationError, webUrl } from "./support.mjs";

const redirects = new Set([301, 302, 303, 307, 308]);
const transientStatuses = new Set([408, 425, 429, 500, 502, 503, 504]);
const transientErrors = new Set(["ECONNRESET", "ECONNREFUSED", "EAI_AGAIN", "ETIMEDOUT", "EPIPE", "ERR_STREAM_PREMATURE_CLOSE", "UND_ERR_SOCKET"]);
const denied = new BlockList();
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [network, length] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
]) denied.addSubnet(network, length);
for (const [network, length] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]]) {
  denied.addSubnet(network, length, "ipv6");
}

export async function publicAddresses(url, resolveHost = lookup, signal = AbortSignal.timeout(30_000)) {
  const host = url.hostname.replace(/^\[|\]$/gu, "");
  const family = isIP(host);
  let entries;
  if (family) entries = [{ address: host, family }];
  else {
    signal.throwIfAborted();
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try { entries = await Promise.race([resolveHost(host, { all: true }), aborted]); }
    finally { signal.removeEventListener("abort", onAbort); }
  }
  if (!entries.length || entries.some(({ address, family }) => family === 4 ? denied.check(address) :
    family !== 6 || !globalV6.check(address, "ipv6") || denied.check(address, "ipv6"))) {
    throw new MigrationError("FILE_NETWORK_DENIED", "The source resolves to a private or reserved address. Use the Burbot service or verified local recovery.");
  }
  return entries;
}

function send(url, targets, signal) {
  return new Promise((resolve, reject) => {
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      signal, agent: false,
      headers: { Accept: "*/*", "Accept-Encoding": "identity" },
      lookup: (_host, options, done) => {
        if (options.all) done(null, targets);
        else done(null, targets[0].address, targets[0].family);
      },
    }, resolve);
    request.on("error", reject);
    request.end();
  });
}

export async function downloadHttp(input, { signal = AbortSignal.timeout(30_000), resolveHost = lookup, request = send } = {}) {
  let url = webUrl(input);
  for (let hop = 0; hop <= 5; hop++) {
    if (!url) throw new MigrationError("INVALID_FILE_URL", "The source has no usable HTTP(S) download URL.");
    const targets = await publicAddresses(url, resolveHost, signal);
    signal.throwIfAborted();
    const response = await request(url, targets, signal);
    const { statusCode: status } = response;
    if (redirects.has(status)) {
      response.destroy();
      try { url = response.headers.location ? webUrl(new URL(response.headers.location, url)) : null; }
      catch { url = null; }
      continue;
    }
    if (status === 200) return response;
    response.destroy();
    const auth = [401, 403].includes(status);
    const error = new MigrationError(auth ? "FILE_AUTH_REQUIRED" : `FILE_HTTP_${status}`,
      `The file server returned HTTP ${status}.` + (auth ? " Open the original URL in your authorized browser for review." : ""));
    const retryAfter = response.headers["retry-after"];
    const delay = /^\d+$/u.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
    error.retryable = transientStatuses.has(status) && !(delay > 2_000);
    error.retryAfter = Math.max(0, delay || 0);
    throw error;
  }
  throw new MigrationError("FILE_REDIRECT_LIMIT", "The file server redirected too many times.");
}

export async function retryDownload(action, timeoutMs) {
  for (let attempt = 0; ; attempt++) {
    const signal = AbortSignal.timeout(timeoutMs);
    try { return await action(signal); }
    catch (error) {
      if (attempt < 2 && (signal.aborted || error.retryable || transientErrors.has(error.code ?? error.cause?.code))) {
        await pause(Math.max(200 * 2 ** attempt, error.retryAfter ?? 0));
        continue;
      }
      if (signal.aborted || error.code === "BURBOT_TIMEOUT") throw new MigrationError("FILE_TIMEOUT", "The file download exceeded the configured timeout.");
      if (error instanceof MigrationError) throw error;
      throw new MigrationError("FILE_TRANSFER_FAILED", "The file transfer failed or ended before the complete document arrived.");
    }
  }
}
