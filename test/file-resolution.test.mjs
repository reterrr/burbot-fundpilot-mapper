import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BurbotApi } from "../src/burbot/mapper-api.mjs";
import { normalizePortable } from "../src/burbot/portable.mjs";
import { Files, MiB } from "../src/migration/files.mjs";
import { downloadHttp } from "../src/migration/http-files.mjs";
import { buildPlan } from "../src/migration/planner.mjs";
import { loadRegistry } from "../src/migration/registry.mjs";
import { migrate } from "../src/migration/run.mjs";
import { sha256 } from "../src/migration/support.mjs";

const id = "61752576-43bc-4e29-9bae-61d27d854a9c";
const token = "mapper-disposable-fixture-access-token";
const localUrl = "http://127.0.0.1:8765/files/" + id + "/document.pdf";
const urlOf = (route) => "http://documents.example" + route;
const pdf = (body) => Buffer.from("%PDF-1.7\n" + body + "\n%%EOF");
const local = pdf("local");
const document = (url, sourceFields = {}) => ({ name: "document.pdf", url, fileType: "PDF", sourceFields });

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "mapper-files-"));
  const calls = new Map();
  let active = 0, peak = 0;
  let publicDocument = pdf("remote version one");
  const server = createServer(async (req, res) => {
    const path = req.url;
    calls.set(path, (calls.get(path) ?? 0) + 1);
    const send = (body, headers = {}) => {
      res.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": body.length, ...headers });
      res.end(body);
    };
    if (path === "/api/mapper/files/" + id) {
      if (req.headers.authorization !== "Bearer " + token) return res.writeHead(401).end();
      return send(local, { "X-Burbot-File-Type": "PDF", "X-Burbot-Sha256": sha256(local) });
    }
    assert.equal(req.headers.authorization, undefined);
    if (path === "/redirect") return res.writeHead(302, { Location: "/one" }).end();
    if (path === "/blocked-redirect") return res.writeHead(302, { Location: "http://127.0.0.1:8765/state" }).end();
    if (path === "/403") return res.writeHead(403).end();
    if (path === "/404") return res.writeHead(404).end();
    if (path === "/html") return send(Buffer.from("<html>sign in</html>"), { "Content-Type": "text/html" });
    if (path === "/fake") return send(Buffer.from("<html>sign in</html>"));
    if (path === "/timeout") return;
    if (path === "/interrupted" && calls.get(path) === 1) {
      res.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": 2000 });
      res.write(pdf("partial"));
      return res.socket.destroySoon();
    }
    if (path.startsWith("/large")) {
      active++;
      peak = Math.max(peak, active);
      const chunk = Buffer.alloc(256 * 1024);
      const size = 27 * MiB;
      res.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": size });
      res.write("%PDF-");
      for (let offset = 5; offset < size; offset += chunk.length) {
        if (!res.write(chunk.subarray(0, Math.min(chunk.length, size - offset)))) await once(res, "drain");
      }
      active--;
      return res.end();
    }
    return send(path === "/two" ? pdf("remote version two") : publicDocument);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
    return rm(directory, { recursive: true, force: true });
  });
  const origin = "http://127.0.0.1:" + server.address().port;
  const burbot = new BurbotApi({ url: origin, token });
  // Route the fixture's public hostname to a disposable server only in the
  // test transport. The resolver still checks and pins every redirect address.
  const openRemote = (url, options) => downloadHttp(url, {
    ...options,
    resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
    request: (target, addresses, signal) => {
      assert.deepEqual(addresses, [{ address: "93.184.216.34", family: 4 }]);
      return new Promise((resolve, reject) => get(origin + target.pathname + target.search, { signal }, resolve).on("error", reject));
    },
  });
  const cache = join(directory, "cache");
  const resolver = (options = {}) => new Files({ directory: cache, openRemote, burbot, ...options });
  return { calls, origin, directory, cache, resolver, close: () => server.close(),
    setPublic: (body) => { publicDocument = body; }, peak: () => peak };
}

test("plans public-only, SQLite-only and mixed Portable inputs with no recovery directory", async (t) => {
  const f = await fixture(t);
  const registry = await loadRegistry(join(f.directory, "registry"), "portable-fixture");
  t.after(() => registry.close());
  for (const [label, urls] of Object.entries({ public: [urlOf("/one")], local: [localUrl],
    mixed: [urlOf("/one"), localUrl] })) {
    const sources = urls.map((url, i) => ({ key: "file-" + i, type: "PDF", url, snapshot: { text: "" } }));
    const portable = { version: 1, offset_unit: "unicode_codepoint", sources, objects: [{
      key: label, type: "operator", data: { name: label }, files: sources.map(({ key }) => ({ key, source: key })),
    }] };
    const { plan } = buildPlan(normalizePortable(portable));
    const reports = await migrate({ plan, registry, files: f.resolver(), mode: "plan",
      remote: { lookup: async () => ({ status: "NOT_FOUND" }), write: () => assert.fail("plan attempted a write") } });
    assert.equal(reports["summary.json"].fileFailures, 0);
    const resolved = reports["reconciliation.json"].filter(({ file }) => file).map(({ file }) => file);
    assert.deepEqual(resolved.map(({ sha256 }) => sha256), urls.map((url) => sha256(url === localUrl ? local : pdf("remote version one"))));
    if (label === "mixed") assert.ok(resolved.some(({ via }) => via === "BURBOT_SQLITE"));
  }
});

test("reuses verified digest cache first; mutable URLs and distinct same-name PDFs are verified separately", async (t) => {
  const f = await fixture(t);
  const first = await f.resolver().prepare(document(urlOf("/redirect")));
  assert.equal(first.sha256, sha256(pdf("remote version one")));
  const same = await f.resolver().prepare(document(urlOf("/404"), { sha256: first.sha256, sizeBytes: first.bytes }));
  assert.equal(same.via, "CACHE");
  assert.equal(f.calls.has("/404"), false);
  await writeFile(first.path, pdf("corrupted cache"));
  const repair = await f.resolver().prepare(document(urlOf("/one"), { sha256: first.sha256 }));
  assert.equal(repair.via, "REMOTE_URL");
  assert.equal(sha256(await readFile(repair.path)), first.sha256);
  const second = await f.resolver().prepare(document(urlOf("/two")));
  assert.notEqual(first.path, second.path);
  f.setPublic(pdf("version changed"));
  const newRevision = await f.resolver().prepare(document(urlOf("/one")), { cachedDigest: first.sha256 });
  assert.equal(newRevision.sha256, sha256(pdf("version changed")));
});

test("permanent HTTP failures, HTML, redirects and private addresses are rejected; transient interruption is retried", async (t) => {
  const f = await fixture(t);
  const files = f.resolver({ timeoutMs: 180 });
  for (const [route, code] of [
    ["/403", "FILE_AUTH_REQUIRED"], ["/404", "FILE_HTTP_404"], ["/html", "FILE_NOT_DOCUMENT"],
    ["/fake", "FILE_FORMAT_MISMATCH"], ["/blocked-redirect", "FILE_NETWORK_DENIED"],
  ]) {
    await assert.rejects(files.prepare(document(urlOf(route))), { code });
    assert.equal(f.calls.get(route), 1);
  }
  await assert.rejects(files.prepare(document(urlOf("/timeout"))), { code: "FILE_TIMEOUT" });
  assert.equal(f.calls.get("/timeout"), 3);
  assert.equal((await files.prepare(document(urlOf("/interrupted")))).sha256, sha256(pdf("remote version one")));
  assert.equal(f.calls.get("/interrupted"), 2);
  assert.ok((await readdir(f.cache)).every((name) => !name.endsWith(".part")));
  await assert.rejects(downloadHttp("http://[::ffff:7f00:1]/private"), { code: "FILE_NETWORK_DENIED" });
  await assert.rejects(downloadHttp("https://user:pass@example.org/document.pdf"), { code: "INVALID_FILE_URL" });
  await assert.rejects(files.prepare(document(urlOf("/one"), { sizeBytes: 47 })), { code: "FILE_SIZE_MISMATCH" });
});

test("failed local service is reported and explicit recovery requires the matching SHA-256", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.directory, "document.pdf"), local);
  const unconfigured = f.resolver({ burbot: new BurbotApi({ url: f.origin }) });
  await assert.rejects(unconfigured.prepare(document(localUrl)), { code: "BURBOT_TOKEN_REQUIRED" });
  f.close();
  const files = f.resolver({ localDirectory: f.directory, timeoutMs: 250 });
  await assert.rejects(files.prepare(document(localUrl)), /filename match alone/u);
  const recovered = await files.prepare(document(localUrl, { sha256: sha256(local) }));
  assert.equal(recovered.via, "LOCAL_RECOVERY");
  await assert.rejects(files.prepare(document(localUrl, { sha256: sha256(pdf("same name, different content")) })), /declared SHA-256/u);
  const cached = await f.resolver().prepare(document(localUrl), { cachedDigest: sha256(local) });
  assert.equal(cached.via, "CACHE");
});

test("large imports resolve only two concurrent streams and deduplicate by source identity", async (t) => {
  const f = await fixture(t);
  const sources = Array.from({ length: 4 }, (_, i) => ({ key: "large-" + i, type: "PDF",
    url: urlOf("/large/" + i + ".pdf"), snapshot: { text: "" } }));
  const files = Array.from({ length: 1_000 }, (_, i) => ({ key: "physical-" + i, source: sources[i % sources.length].key }));
  const plan = buildPlan(normalizePortable({ version: 1, offset_unit: "unicode_codepoint", sources, objects: [
    { type: "operator", key: "large-import", data: { name: "Large import" }, files },
  ] })).plan;
  const registry = {
    get: () => null,
    save: (_aliases, row) => row,
    targetClaimed: () => false,
    pendingProjects: () => [],
  };
  const reports = await migrate({ plan, registry, files: f.resolver(), mode: "plan", uploadLimit: 25 * MiB,
    remote: { lookup: async () => ({ status: "NOT_FOUND" }) } });
  assert.equal(reports["summary.json"].fileCounts.REMOTE_URL, 1_000);
  assert.equal(f.peak(), 2);
  assert.equal(reports["issues.json"].unavailableFiles.length, 1_000);
  assert.ok(reports["issues.json"].unavailableFiles.every((row) => row.file.bytes === 27 * MiB &&
    row.problems[0].code === "TARGET_UPLOAD_SIZE_LIMIT"));
  for (const { url } of sources) assert.equal(f.calls.get(new URL(url).pathname), 1);
});
