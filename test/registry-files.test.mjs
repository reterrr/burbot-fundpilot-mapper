import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadRegistry } from "../src/migration/registry.mjs";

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

test("a legacy pending project retains its ID after restart and claims it only in its namespace", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mapper-project-registry-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const registry = await loadRegistry(dir, "first");
  const target = { id: "2081", scope: "3081" };
  const entry = registry.save(["project-key"], { sourceKey: "test-project", entityType: "OPERATOR_PROJECT",
    status: "FAILED", target, pending: { fingerprint: "legacy" }, error: { code: "WRITE_UNCONFIRMED" } });
  assert.equal(registry.targetClaimed({ ...target, scope: "3082" }, "OPERATOR_PROJECT", null), true);
  assert.equal(registry.targetClaimed(target, "OPERATOR_PROJECT", entry), false);
  registry.close();

  const other = await loadRegistry(dir, "other");
  assert.deepEqual(other.pendingProjects(), []);
  other.close();
  const reopened = await loadRegistry(dir, "first");
  t.after(() => reopened.close());
  assert.equal(reopened.pendingProjects()[0].target.id, target.id);
  assert.equal(reopened.pendingProjects()[0].pending.fingerprint, "legacy");
});
