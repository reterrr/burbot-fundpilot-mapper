import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MigrationError } from "./support.mjs";

function openDatabase(path) {
  return new DatabaseSync(path, { timeout: 0 });
}

export async function loadRegistry(directory, namespace) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const lockPath = join(directory, "migration-lock.sqlite");
  const registryPath = join(directory, "fundpilot.sqlite");
  const lock = openDatabase(lockPath);
  let database;
  try {
    try {
      // Keep one runner against this registry, including across container PID namespaces.
      lock.exec("BEGIN IMMEDIATE");
    } catch {
      throw new MigrationError("REGISTRY_BUSY", "A migration is already using this data directory or the lock is not writable.");
    }
    database = openDatabase(registryPath);
    await chmod(lockPath, 0o600);
    await chmod(registryPath, 0o600);
    database.exec("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;");
    database.exec(`
      CREATE TABLE IF NOT EXISTS mappings (
        id INTEGER PRIMARY KEY,
        namespace TEXT NOT NULL,
        record TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS aliases (
        namespace TEXT NOT NULL,
        source_key TEXT NOT NULL,
        mapping_id INTEGER NOT NULL REFERENCES mappings(id),
        PRIMARY KEY(namespace, source_key)
      );
      CREATE INDEX IF NOT EXISTS mappings_verified_file ON mappings(namespace, json_extract(record,'$.verifiedFileDigest'))
        WHERE json_extract(record,'$.entityType')='PHYSICAL_FILE';
    `);
  } catch (error) {
    database?.close();
    lock.close();
    throw error;
  }
  const findAlias = database.prepare("SELECT mapping_id FROM aliases WHERE namespace=? AND source_key=?");
  const fetchRecord = database.prepare("SELECT record FROM mappings WHERE id=? AND namespace=?");
  const insert = database.prepare("INSERT INTO mappings(namespace,record) VALUES(?,?)");
  const update = database.prepare("UPDATE mappings SET record=? WHERE id=? AND namespace=?");
  const link = database.prepare("INSERT OR IGNORE INTO aliases(namespace,source_key,mapping_id) VALUES(?,?,?)");
  const otherTargets = database.prepare(`
    SELECT id FROM mappings WHERE namespace=? AND json_extract(record,'$.target.id')=?
        AND json_extract(record,'$.entityType')=?
        AND (? IN ('OPERATOR_PROJECT','RECRUITMENT','OPERATOR') OR json_extract(record,'$.target.scope') IS ?)
  `);
  const otherRows = database.prepare(`
    SELECT id FROM mappings WHERE namespace=? AND json_extract(record,'$.entityType')=?
      AND json_extract(record,'$.target.scope')=? AND json_extract(record,'$.target.rowFingerprint')=?
  `);
  const pendingProjects = database.prepare(`
    SELECT record FROM mappings WHERE namespace=? AND json_extract(record,'$.entityType')='OPERATOR_PROJECT'
      AND json_type(record,'$.pending')='object' ORDER BY id
  `);
  const pendingWriteCount = database.prepare(`
    SELECT count(*) AS total FROM mappings WHERE namespace=? AND json_type(record,'$.pending')='object'
  `);
  const fileTargets = database.prepare(`
    SELECT DISTINCT json_extract(record,'$.verifiedFileTargetId') AS target FROM mappings WHERE namespace=?
      AND json_extract(record,'$.entityType')='PHYSICAL_FILE' AND json_extract(record,'$.verifiedFileDigest')=?
  `);

  function get(keys) {
    const hits = new Set(keys.map((key) => findAlias.get(namespace, key)?.mapping_id).filter(Boolean));
    if (hits.size > 1) throw new MigrationError("REGISTRY_AMBIGUOUS", "Source aliases belong to different recorded identities.");
    const [id] = hits;
    return id ? { id, ...JSON.parse(fetchRecord.get(id, namespace).record) } : null;
  }

  return {
    get,
    pendingProjects() {
      return pendingProjects.all(namespace).map(({ record }) => JSON.parse(record));
    },
    pendingWriteCount() {
      return pendingWriteCount.get(namespace).total;
    },
    verifiedFileIds(digest) {
      return fileTargets.all(namespace, digest).map(({ target }) => target).filter(Boolean);
    },
    targetClaimed(target, type, record) {
      if (!target || type === "PHYSICAL_FILE") return false;
      return otherTargets.all(namespace, target.id, type, type, target.scope ?? null)
        .some(({ id }) => id !== record?.id) || Boolean(target.rowFingerprint &&
        otherRows.all(namespace, type, target.scope, target.rowFingerprint).some(({ id }) => id !== record?.id));
    },
    save(keys, record) {
      const { id, ...data } = record;
      database.exec("BEGIN IMMEDIATE");
      try {
        const existing = get(keys);
        if (existing && existing.id !== id) {
          throw new MigrationError("REGISTRY_AMBIGUOUS", "Source aliases already belong to a different checkpoint.");
        }
        const json = JSON.stringify(data);
        const row = id ?? Number(insert.run(namespace, json).lastInsertRowid);
        if (id) update.run(json, id, namespace);
        for (const key of keys) link.run(namespace, key, row);
        database.exec("COMMIT");
        return { id: row, ...data };
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
    close() {
      database.close();
      lock.close();
    },
  };
}
