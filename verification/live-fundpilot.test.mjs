import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { connectFundPilot } from "../src/fundpilot/browser.mjs";

const enabled = process.env.FUNDPILOT_LIVE_TEST === "1";
test("authorized FundPilot test account resolves seeded operator, project and recruitment", {
  skip: !enabled, timeout: 300_000,
}, async (t) => {
  const { FUNDPILOT_TEST_STORAGE_STATE: authPath, FUNDPILOT_TEST_URL: baseUrl,
    FUNDPILOT_TEST_IDENTITIES: identitiesPath } = process.env;
  assert.ok(authPath && baseUrl && identitiesPath, "Configure the dedicated test account and its known-record fixture.");
  const fixture = JSON.parse(await readFile(identitiesPath, "utf8"));
  const browser = await connectFundPilot({ baseUrl, authPath, readOnly: true });
  t.after(() => browser.close());
  const verify = async (entityType, payload, context, expectedId) => {
    const operation = { entityType, payload };
    const result = await browser.remote.lookup({ operation, payload, context });
    assert.equal(result.status, "FOUND_EXACT", result.problem?.code);
    assert.equal(result.target.id, String(expectedId));
    return result.target;
  };
  const operator = await verify("OPERATOR", fixture.operator.fields, {}, fixture.operator.id);
  const project = await verify("OPERATOR_PROJECT", fixture.project.fields, { operator }, fixture.project.id);
  await verify("RECRUITMENT", fixture.recruitment.fields, { operator, project }, fixture.recruitment.id);
});
