import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Files, downloadHttp } from "../src/migration/files.mjs";
import { loadRegistry } from "../src/migration/registry.mjs";
import { sha256 } from "../src/migration/support.mjs";

test("persistent aliases and pending state survive closing the process registry", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mapper-registry-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = await loadRegistry(dir, "tenant");
  const rec = db.save(["key", "alias"], { entityType: "OPERATOR", status: "NEW", pending: { fingerprint: "one" } });
  assert.equal(rec.id, db.get(["alias"]).id);
  await assert.rejects(loadRegistry(dir, "other namespace"), { code: "REGISTRY_BUSY" });
  db.close();
  const reopen = await loadRegistry(dir, "tenant");
  t.after(() => reopen.close());
  assert.equal(reopen.get(["key"]).pending.fingerprint, "one");
  assert.equal(reopen.get(["alias", "key"]).status, "NEW");
  const target = { id: "80", scope: "", url: "https://example.test/80" };
  reopen.save(["key"], { ...rec, status: "CREATED", target });
  assert.equal(reopen.targetClaimed(target, "OPERATOR", null), true);
  assert.equal(reopen.targetClaimed(target, "OPERATOR", rec), false);
});

test("loopback file recovery hashes real bytes and reuses a single downloaded artifact", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mapper-files-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bytes = Buffer.from("%PDF-1.4\n% synthetic PDF payload\n%%EOF\n");
  await writeFile(join(dir, "template.pdf"), bytes);
  const files = new Files({ directory: join(dir, "cache"), localDirectory: dir });
  const doc = { name: "template.pdf", url: "http://127.0.0.1:8765/files/template.pdf", fileType: "PDF",
    sourceFields: { sha256: sha256(bytes), sizeBytes: bytes.length } };
  const result = await files.prepare(doc);
  assert.equal(result.sha256, sha256(bytes));
  assert.deepEqual(await readFile(result.path), bytes);
  assert.equal((await files.prepare(doc)).path, result.path);
  await writeFile(join(dir, "Template.PDF"), bytes);
  await assert.rejects(files.prepare(doc), /Several local files/u);
  await assert.rejects(new Files({ directory: dir }).prepare(doc), { code: "UNAVAILABLE" });
});

test("file location redirects, response type, and explicit original-service mapping", async (t) => {
  const server = createServer((request, response) => {
    if (request.url === "/files/template.pdf") {
      response.writeHead(200, { "content-type": "application/pdf" });
      response.end("%PDF-1.4\n%%EOF");
    } else if (request.url === "/files/redirect") {
      response.writeHead(302, { location: "http://127.0.0.1:9999/private" });
      response.end();
    } else {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<h1>Login page</h1>");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;
  const bytes = await downloadHttp("http://127.0.0.1:8765/files/template.pdf", origin);
  assert.ok(bytes.subarray(0, 5).equals(Buffer.from("%PDF-")));
  await assert.rejects(downloadHttp("http://127.0.0.1:8765/files/error", origin), /did not return a document/u);
  await assert.rejects(downloadHttp("http://127.0.0.1:8765/files/redirect", origin), /private or reserved/u);
  await assert.rejects(downloadHttp("https://user:pass@example.org/document.pdf"), { code: "UNAVAILABLE" });
});
