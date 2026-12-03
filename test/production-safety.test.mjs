import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";

const exec = promisify(execFile);
const cwd = fileURLToPath(new URL("../", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/portable-workspace.json", import.meta.url));

async function denied(t, content, expected, extra = []) {
  const dir = await mkdtemp(join(tmpdir(), "mapper-production-guard-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, "burbot-portable.json");
  await writeFile(input, content);
  let error;
  try {
    await exec(process.execPath, ["src/mapper.mjs", "--input", input,
      "--out", join(dir, "reports"), "--mode", "apply",
      "--base-url", "https://fundpilot.pl", ...extra], { cwd, timeout: 15_000 });
  } catch (caught) {
    error = caught;
  }
  assert.equal(error?.code, 1, error?.stderr || "Production write unexpectedly proceeded.");
  assert.match(error.stderr, new RegExp(expected));
  const summary = JSON.parse(await readFile(join(dir, "reports/summary.json"), "utf8"));
  assert.equal(summary.error.code, expected);
}

test("synthetic smoke fixtures can never be applied to production even with confirmation", async (t) => {
  await denied(t, await readFile(fixture, "utf8"), "SYNTHETIC_PRODUCTION_INPUT",
    ["--confirm-production"]);
});

test("production apply requires an explicit confirmation for ordinary exports", async (t) => {
  const source = await readFile(fixture, "utf8");
  const ordinary = source.replaceAll("arleg-fixture", "prod-operator-id")
    .replaceAll("grant-r16", "prod-grant-id")
    .replaceAll("round-r16", "prod-round-id");
  assert.notEqual(ordinary, source);
  await denied(t, ordinary, "PRODUCTION_WRITE_NOT_CONFIRMED");
});
