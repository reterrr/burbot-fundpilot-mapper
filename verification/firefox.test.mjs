import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, get } from "node:https";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { firefox } from "playwright";
import { Files } from "../src/migration/files.mjs";
import { FirefoxFiles } from "../src/migration/firefox-files.mjs";
import { downloadHttp } from "../src/migration/http-files.mjs";
import { sha256 } from "../src/migration/support.mjs";

test("an authorized Firefox GET retries HTTP 403 and verifies the returned document bytes", { timeout: 45_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "mapper-firefox-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const host = "documents.mapper.test";
  const origin = "https://" + host;
  const dns = async () => [{ address: "1.1.1.1", family: 4 }];
  const certificates = process.env.MAPPER_TEST_TLS_DIR || directory;
  const keyPath = join(certificates, "fixture.key");
  const certPath = join(certificates, "fixture.pem");
  if (certificates === directory) {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=" + host, "-addext", "subjectAltName=DNS:" + host, "-keyout", keyPath, "-out", certPath],
    { stdio: "ignore" });
  }
  const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
  const pdf = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(512 * 1024, 32), Buffer.from("\n%%EOF\n")]);
  const requests = [];
  const server = createServer({ key, cert }, (request, response) => {
    const browser = /Firefox\//u.test(request.headers["user-agent"] ?? "");
    requests.push({ path: request.url, browser, cookie: request.headers.cookie, credentials: request.headers.authorization });
    if (!browser) return response.writeHead(403).end();
    switch (request.url) {
      case "/document.pdf":
        return response.writeHead(200, { "content-type": "application/pdf", "content-length": pdf.length,
          "content-disposition": 'attachment; filename="document.pdf"', "set-cookie": "browser-secret=ignored" }).end(pdf);
      case "/looks-like-a-document.pdf":
        return response.writeHead(200, { "content-type": "application/pdf" }).end("<!doctype html><title>Login</title>");
      case "/login.pdf":
        return response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Login</title>");
      case "/redirect.pdf":
        return response.writeHead(302, { location: origin + "/document.pdf" }).end();
      default:
        return response.writeHead(404).end();
    }
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = server.address().port;
  const transport = new FirefoxFiles(origin, {
    resolveHost: dns,
    dial(options) {
      assert.deepEqual(options, { host: "1.1.1.1", port: 443, family: 4 });
      return connect({ host: "127.0.0.1", port });
    },
    // The local fixture has a freshly generated certificate. Production
    // launches Firefox with normal certificate validation.
    async launch(options) {
      const browser = await firefox.launch(options);
      return {
        newContext: (contextOptions) => browser.newContext({ ...contextOptions, ignoreHTTPSErrors: true }),
        close: () => browser.close(),
      };
    },
  });
  t.after(() => transport.close());
  const storage = new Files({ directory, firefox: transport, maxBytes: 1024 * 1024,
    openRemote: (url, { signal }) => downloadHttp(url, { signal, resolveHost: dns,
      request: (target, _addresses, requestSignal) => new Promise((resolve, reject) => {
        get({ host: "127.0.0.1", port, servername: host, ca: cert, path: target.pathname, signal: requestSignal },
          resolve).once("error", reject);
      }) }) });
  const file = (path, metadata = {}) => ({ url: origin + path, name: "original.pdf", fileType: "PDF", sourceFields: metadata });

  const artifact = await storage.prepare(file("/document.pdf", { sha256: sha256(pdf), sizeBytes: pdf.length }));
  assert.equal(artifact.via, "FIREFOX");
  assert.equal(artifact.sha256, sha256(pdf));
  assert.deepEqual(await readFile(artifact.path), pdf);
  assert.deepEqual(requests.map(({ path, browser }) => [path, browser]),
    [["/document.pdf", false], ["/document.pdf", true]]);
  await assert.rejects(storage.prepare(file("/login.pdf")), { code: "FILE_NOT_DOCUMENT" });
  await assert.rejects(storage.prepare(file("/looks-like-a-document.pdf")), { code: "FILE_FORMAT_MISMATCH" });
  await assert.rejects(storage.prepare(file("/document.pdf", { sha256: "f".repeat(64) })), { code: "FILE_SHA256_MISMATCH" });
  await assert.rejects(storage.prepare(file("/document.pdf", { sizeBytes: pdf.length - 1 })), { code: "FILE_SIZE_MISMATCH" });
  await assert.rejects(storage.prepare(file("/redirect.pdf")), { code: "FIREFOX_RETRIEVAL_FAILED" });
  assert.equal(requests.filter(({ browser, path }) => browser && path === "/document.pdf").length, 3);
  assert.ok(requests.every(({ cookie, credentials }) => !cookie && !credentials));
  assert.equal(transport.allows("https://another.mapper.test/document.pdf"), false);
  assert.throws(() => new FirefoxFiles(origin + "/path"), { code: "INVALID_FIREFOX_ORIGIN" });
});
