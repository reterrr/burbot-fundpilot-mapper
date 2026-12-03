import assert from "node:assert/strict";
import { test } from "node:test";
import { formatMigrationReview } from "../src/migration/review-links.mjs";

const baseUrl = "https://fundpilot.pl";
const operatorProject = {
  id: "operator_project:grant-r16:arleg-fixture",
  entityType: "OPERATOR_PROJECT",
  status: "AMBIGUOUS",
  lookup: {
    status: "AMBIGUOUS",
    candidates: [{ id: "27", url: "https://fundpilot.pl/dashboard/funding/library?programId=27" }],
  },
  problems: [{ code: "AMBIGUOUS", message: "Owner not confirmed." }],
  unsupported: [{ field: "number", code: "UNSUPPORTED_TARGET_FIELD" }],
};

test("prints confirmed candidate URL and folds blocked descendants under their root", () => {
  const reports = {
    "summary.json": { unsupportedFields: 1 },
    "execution.json": [
      { id: "operator:arleg-fixture", entityType: "OPERATOR", status: "VERIFIED",
        target: { url: "https://fundpilot.pl/dashboard/admin/funding/operators/140" }, unsupported: [] },
      operatorProject,
      { id: "recruitment:round-r16", entityType: "RECRUITMENT", status: "BLOCKED",
        problems: [{ code: "BLOCKED_DEPENDENCY", dependencies: [operatorProject.id] }], unsupported: [] },
      { id: "funding_variant:micro", entityType: "FUNDING_VARIANT", status: "BLOCKED",
        problems: [{ code: "BLOCKED_DEPENDENCY", dependencies: ["recruitment:round-r16"] }], unsupported: [] },
    ],
    "conflicts.json": { retainedServices: [] },
  };
  const formatted = formatMigrationReview(reports, { baseUrl });
  assert.match(formatted, /Review required \(1 direct issue\(s\), 2 blocked dependent operation\(s\)\)/u);
  assert.match(formatted, /https:\/\/fundpilot\.pl\/dashboard\/funding\/library\?programId=27/u);
  assert.match(formatted, /2 BLOCKED dependent operation\(s\), root operator_project:grant-r16:arleg-fixture/u);
  assert.match(formatted, /Unmapped\/unsupported values \(1 total/u);
});

test("never prints a candidate URL outside the configured dashboard", () => {
  const report = { "execution.json": [{
    ...operatorProject,
    lookup: { candidates: [{ url: "https://malicious.example/dashboard/funding/library?programId=27" }] },
    unsupported: [],
  }] };
  const formatted = formatMigrationReview(report, { baseUrl });
  assert.doesNotMatch(formatted, /malicious\.example/u);
  assert.match(formatted, /FundPilot section  https:\/\/fundpilot\.pl\/dashboard\/funding\/library/u);
});

test("does not label normal plan WAITING operations as failures", () => {
  const reports = {
    "execution.json": [],
    "reconciliation.json": [{ id: "project:one", entityType: "OPERATOR_PROJECT", status: "WAITING",
      problems: [{ code: "WAITING_FOR_PARENT" }], unsupported: [] }],
    "summary.json": { unsupportedFields: 0 },
  };
  assert.equal(formatMigrationReview(reports, { baseUrl }), "");
});

test("includes target and retained service category for unsupported fields", () => {
  const reports = {
    "execution.json": [{
      id: "operator:fixture", entityType: "OPERATOR", status: "VERIFIED",
      target: { url: "https://fundpilot.pl/dashboard/admin/funding/operators/140" },
      unsupported: [{ field: "nip" }], problems: [],
    }],
    "summary.json": { unsupportedFields: 2 },
    "conflicts.json": { retainedServices: [{ label: "Doradztwo" }] },
  };
  const formatted = formatMigrationReview(reports, { baseUrl });
  assert.match(formatted, /nip/u);
  assert.match(formatted, /operators\/140/u);
  assert.match(formatted, /Doradztwo/u);
});

test("read-only plan reports links from reconciliation, not empty execution", () => {
  const reports = {
    "execution.json": [],
    "reconciliation.json": [operatorProject],
    "summary.json": { unsupportedFields: 0 },
  };
  const formatted = formatMigrationReview(reports, { baseUrl });
  assert.match(formatted, /programId=27/u);
  assert.match(formatted, /AMBIGUOUS/u);
});

test("prints original URLs and bounds direct issue, file and root-cause output", () => {
  const rows = Array.from({ length: 1_000 }, (_, i) => [{
    id: `file:${i}`, sourceObjectId: `round:${i}`, entityType: "PHYSICAL_FILE", status: "BLOCKED",
    fileStatus: "UNAVAILABLE", file: { name: "formularz.pdf", originalUrl: `https://operator.test/files/${i}` },
    problems: [{ code: "FILE_AUTH_REQUIRED", message: "The file server returned HTTP 403." }],
  }, {
    id: `condition:${i}`, entityType: "DOCUMENT_REQUIREMENT", status: "BLOCKED",
    problems: [{ code: "BLOCKED_DEPENDENCY", dependencies: [`file:${i}`] }],
  }]).flat();
  const formatted = formatMigrationReview({ "reconciliation.json": rows }, { baseUrl, limit: 5 });
  assert.match(formatted, /HTTP 403/u);
  assert.match(formatted, /Original URL  https:\/\/operator\.test\/files\/0/u);
  assert.match(formatted, /995 more dependency roots in issues\.json/u);
  assert.ok(formatted.split("\n").length < 40);
});
