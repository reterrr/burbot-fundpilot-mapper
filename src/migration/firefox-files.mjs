import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { firefox } from "playwright";
import { publicAddresses } from "./http-files.mjs";
import { MigrationError, webUrl } from "./support.mjs";

const chunkBytes = 256 * 1024;
const failure = (message) => new MigrationError("FIREFOX_RETRIEVAL_FAILED", message);

function authorizedOrigins(value) {
  return new Set(String(value ?? "").split(",").map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const url = webUrl(entry);
    if (!url || url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash) {
      throw new MigrationError("INVALID_FIREFOX_ORIGIN", "Set MAPPER_FIREFOX_ORIGINS to comma-separated HTTPS origins.");
    }
    return url.origin;
  }));
}

export class FirefoxFiles {
  constructor(origins, { launch = (options) => firefox.launch(options), dial = connect, resolveHost } = {}) {
    this.origins = authorizedOrigins(origins);
    this.launch = launch;
    this.dial = dial;
    this.resolveHost = resolveHost;
  }

  allows(input) {
    return this.origins.has(webUrl(input)?.origin);
  }

  async connectBrowser() {
    this.endpoints = new Map();
    this.sockets = new Set();
    this.proxy = createServer((_request, response) => response.writeHead(403).end());
    this.proxy.on("connect", (request, source, head) => {
      const endpoint = this.endpoints.get(request.url);
      if (!endpoint) {
        source.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return;
      }
      const target = this.dial({ host: endpoint.address, port: endpoint.port, family: endpoint.family });
      this.sockets.add(source);
      target.once("connect", () => {
        source.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) target.write(head);
        source.pipe(target);
        target.pipe(source);
      });
      target.on("error", () => source.destroy());
      source.on("error", () => target.destroy());
      source.once("close", () => {
        this.sockets.delete(source);
        target.destroy();
      });
      target.once("close", () => source.end());
    });
    this.proxy.listen(0, "127.0.0.1");
    await once(this.proxy, "listening");
    try {
      this.browserDirectory = await mkdtemp(join(tmpdir(), "mapper-firefox-"));
      // Firefox also initializes configuration outside its Playwright profile.
      // Keep that state away from the user's browser and support non-root containers.
      const env = { ...process.env, XDG_CONFIG_HOME: this.browserDirectory, XDG_CACHE_HOME: this.browserDirectory };
      delete env.BURBOT_MAPPER_TOKEN;
      return await this.launch({ env, proxy: { server: "http://127.0.0.1:" + this.proxy.address().port } });
    } catch {
      throw new MigrationError("FIREFOX_UNAVAILABLE", "Install the mapper's pinned Playwright Firefox to use browser retrieval.");
    }
  }

  async open(input, signal) {
    if (!this.allows(input)) throw failure("The source origin has no Firefox retrieval authorization.");
    const url = webUrl(input);
    url.hash = "";
    const addresses = await publicAddresses(url, this.resolveHost, signal);
    const address = addresses.find(({ family }) => family === 4) ?? addresses[0];
    const port = Number(url.port || 443);
    const endpoint = url.hostname + ":" + port;
    this.browser ??= this.connectBrowser();
    const browser = await this.browser;
    signal.throwIfAborted();
    // Pin the browser's CONNECT request to the same checked public address as
    // regular downloads. The browser does the TLS and HTTP itself.
    const active = this.endpoints.get(endpoint) ?? { ...address, port, jobs: 0 };
    active.jobs++;
    this.endpoints.set(endpoint, active);
    let context;
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      signal.removeEventListener("abort", onAbort);
      if (--active.jobs === 0) this.endpoints.delete(endpoint);
      await context?.close().catch(() => {});
    };
    const onAbort = () => { void close(); };
    try {
      context = await browser.newContext({ serviceWorkers: "block" });
      signal.throwIfAborted();
      signal.addEventListener("abort", onAbort, { once: true });
      const blank = new URL("/.well-known/mapper-" + randomUUID(), url.origin).href;
      await context.route("**/*", (route) => {
        const request = route.request();
        if (request.method() === "GET" && request.url() === blank && request.isNavigationRequest()) {
          return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Burbot file retrieval</title>" });
        }
        if (request.method() === "GET" && request.url() === url.href && request.resourceType() === "fetch") return route.continue();
        return route.abort("blockedbyclient");
      });
      const page = await context.newPage();
      await page.goto(blank, { waitUntil: "domcontentloaded" });
      const { status, headers } = await page.evaluate(async (source) => {
        const response = await fetch(source, { credentials: "omit", redirect: "error", cache: "no-store",
          referrerPolicy: "no-referrer" });
        if (response.status === 200) globalThis.mapperFileReader = {
          reader: response.body.getReader(), pending: new Uint8Array(),
        };
        return { status: response.status, headers: Object.fromEntries(response.headers.entries()) };
      }, url.href);
      if (status !== 200) throw failure(`Firefox returned HTTP ${status} for the original URL.`);
      const body = Readable.from((async function* () {
        for (;;) {
          signal.throwIfAborted();
          const base64 = await page.evaluate(async (limit) => {
            const state = globalThis.mapperFileReader;
            if (!state.pending.length) {
              const { value, done } = await state.reader.read();
              if (done) return null;
              state.pending = value;
            }
            const bytes = state.pending.subarray(0, limit);
            state.pending = state.pending.subarray(bytes.length);
            return bytes.toBase64();
          }, chunkBytes);
          if (base64 === null) return;
          yield Buffer.from(base64, "base64");
        }
      })(), { objectMode: false });
      return { body, headers, close };
    } catch (error) {
      await close();
      if (signal.aborted) throw failure("The authorized Firefox download timed out.");
      if (error instanceof MigrationError) throw error;
      throw failure("Firefox could not read the authorized URL. The source may require a signed-in browser or redirect to another origin.");
    }
  }

  async close() {
    try { await (await this.browser?.catch(() => null))?.close(); }
    finally {
      for (const socket of this.sockets ?? []) socket.destroy();
      if (this.proxy?.listening) await new Promise((resolve) => this.proxy.close(resolve));
      if (this.browserDirectory) await rm(this.browserDirectory, { recursive: true, force: true });
    }
  }
}
