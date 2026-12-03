import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";

import { readBurbotState, validateBurbotState } from "../src/burbot/state-reader.mjs";

test("missing optional collections become empty arrays without changing the source", () => {
  const state = Object.freeze({ version: 1, revision: 3, objects: [], rules: [] });
  const validated = validateBurbotState(state);
  assert.equal(validated.revision, 3);
  for (const key of [
    "operatorAssignments",
    "operatorContacts",
    "geographies",
    "financingRules",
    "serviceCategories",
    "fileSources",
    "documentRequirements",
  ]) {
    assert.deepEqual(validated[key], []);
    assert.ok(!Object.hasOwn(state, key));
  }
});

test("checks the version, revision, and required and optional collection types", () => {
  const state = { version: 1, revision: 0, objects: [], rules: [] };
  assert.throws(
    () => validateBurbotState({ ...state, version: 2 }),
    /Unsupported Burbot state version/,
  );
  assert.throws(() => validateBurbotState({ ...state, revision: -1 }), /revision/);
  assert.throws(() => validateBurbotState({ ...state, objects: {} }), /objects must be an array/);
  assert.throws(
    () => validateBurbotState({ ...state, rules: undefined }),
    /rules must be an array/,
  );
  assert.throws(
    () => validateBurbotState({ ...state, fileSources: null }),
    /fileSources must be an array/,
  );
  assert.throws(() => validateBurbotState(null), /must be a JSON object/);
});

test("reads with GET, handles 204 and HTTP errors, and reports malformed JSON without echoing it", async (t) => {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push([request.method, request.url]);
    if (request.url === "/empty") {
      response.writeHead(204).end();
    } else if (request.url === "/invalid") {
      response.writeHead(200).end("synthetic confidential marker");
    } else if (request.url === "/redirect") {
      response.writeHead(302, { Location: "/unexpected" }).end();
    } else {
      response.writeHead(503).end("synthetic confidential service error");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const empty = await readBurbotState({ stateUrl: `${base}/empty` });
  assert.equal(empty.revision, 0);
  assert.deepEqual(empty.objects, []);
  assert.deepEqual(empty.geographies, []);
  await assert.rejects(readBurbotState({ stateUrl: `${base}/invalid` }), {
    message: "Burbot state is invalid JSON.",
  });
  await assert.rejects(readBurbotState({ stateUrl: `${base}/unavailable` }), {
    message: "Burbot state request returned HTTP 503.",
  });
  await assert.rejects(readBurbotState({ stateUrl: `${base}/redirect` }), /Could not connect/);
  assert.deepEqual(requests, [
    ["GET", "/empty"],
    ["GET", "/invalid"],
    ["GET", "/unavailable"],
    ["GET", "/redirect"],
  ]);
});

test("rejects unsafe URLs and inaccessible snapshot files without logging paths or credentials", async () => {
  await assert.rejects(readBurbotState({ stateUrl: "file:///synthetic.json" }), /must use HTTP/);
  await assert.rejects(
    readBurbotState({ stateUrl: "http://example:synthetic-secret@example.test/state" }),
    {
      message: "Burbot state URL must use HTTP(S) without embedded credentials.",
    },
  );
  await assert.rejects(
    readBurbotState({ stateFile: new URL("./fixtures/absent-snapshot.json", import.meta.url) }),
    {
      message: "Could not read the Burbot snapshot file.",
    },
  );
});
