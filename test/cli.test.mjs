import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const fixturePath = fileURLToPath(new URL("./fixtures/synthetic-workspace.json", import.meta.url));
const fixture = await readFile(fixturePath, "utf8");

async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), "burbot-mapper-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("the CLI reads the configured endpoint with GET and writes deterministic private reports", async (t) => {
  const cwd = await scratch(t);
  const requests = [];
  const server = createServer((request, response) => {
    requests.push([request.method, request.url]);
    response.writeHead(200, { "Content-Type": "application/json" }).end(fixture);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const stateUrl = `http://127.0.0.1:${server.address().port}/state`;
  const { stdout } = await exec(process.execPath, [cli, "--strict"], {
    cwd,
    env: { ...process.env, BURBOT_STATE_URL: stateUrl },
  });
  assert.match(stdout, /Operators: 2/);
  assert.match(stdout, /Requirements without templates: 2/);
  assert.match(stdout, /Blocking mapping issues: 0/);
  assert.doesNotMatch(stdout, /operator-a|example\.test|Nabór przykładowy|0123456789/);
  const reports = join(cwd, "migration-output");
  const plan = await readFile(join(reports, "plan.json"), "utf8");
  const summary = await readFile(join(reports, "summary.json"), "utf8");
  assert.equal(JSON.parse(plan).source.revision, 17);
  assert.equal(JSON.parse(summary).counts.duplicateCandidates, 1);
  if (process.platform !== "win32")
    assert.equal((await stat(join(reports, "plan.json"))).mode & 0o777, 0o600);

  const second = join(cwd, "another-output");
  await exec(process.execPath, [cli, "--state-url", stateUrl, "--out", second], {
    cwd,
    env: { ...process.env, BURBOT_STATE_URL: "https://unreachable.example.test/state" },
  });
  assert.equal(await readFile(join(second, "plan.json"), "utf8"), plan);
  assert.equal(await readFile(join(second, "summary.json"), "utf8"), summary);
  assert.deepEqual(requests, [
    ["GET", "/state"],
    ["GET", "/state"],
  ]);
});

test("strict snapshot runs write the reports before returning a nonzero exit on blockers", async (t) => {
  const directory = await scratch(t);
  const state = JSON.parse(fixture);
  state.objects.find((row) => row.id === "round-demo").values.project_id = "synthetic-missing";
  const snapshot = join(directory, "snapshot.json");
  const input = JSON.stringify(state);
  await writeFile(snapshot, input);
  const out = join(directory, "out");
  const args = [cli, "--state-file", snapshot, "--out", out];
  const env = { ...process.env, BURBOT_STATE_URL: "https://unreachable.example.test/state" };
  await assert.rejects(exec(process.execPath, [...args, "--strict"], { env }), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stdout, /Blocking mapping issues: [1-9]/);
    assert.doesNotMatch(error.stdout, /synthetic-missing/);
    return true;
  });
  const summary = JSON.parse(await readFile(join(out, "summary.json"), "utf8"));
  assert.equal(summary.counts.missingReferences, 1);
  assert.ok(summary.operationTypes.BLOCKED > 0);
  assert.ok((await readFile(join(out, "plan.json"), "utf8")).includes("synthetic-missing"));
  assert.equal(await readFile(snapshot, "utf8"), input);
  await exec(process.execPath, args, { env });
});

test("the CLI protects a snapshot even when the report directory is a link to it", async (t) => {
  const directory = await scratch(t);
  const source = join(directory, "source");
  const alias = join(directory, "alias");
  const snapshot = join(source, "plan.json");
  await mkdir(source);
  await writeFile(snapshot, fixture);
  await symlink(source, alias, "junction");
  await assert.rejects(
    exec(process.execPath, [cli, "--state-file", snapshot, "--out", alias]),
    (error) => {
      assert.match(error.stderr, /keeps the source snapshot separate/);
      return true;
    },
  );
  assert.equal(await readFile(snapshot, "utf8"), fixture);
});
