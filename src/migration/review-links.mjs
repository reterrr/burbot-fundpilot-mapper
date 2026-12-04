import { webUrl } from "./support.mjs";

// Report actionable UI links without making extra remote requests or inventing object URLs.
// Only links to the configured FundPilot dashboard are trusted as target links.
const problems = new Set(["AMBIGUOUS", "BLOCKED", "FAILED", "UPDATE_AVAILABLE"]);
const genericPaths = {
  OPERATOR: "/dashboard/admin/funding?view=institutions",
  OPERATOR_PROJECT: "/dashboard/funding/library",
  SHARED_PROJECT_RELATIONSHIP: "/dashboard/funding/library",
  RECRUITMENT: "/dashboard/admin/funding",
  RECRUITMENT_CONDITIONS: "/dashboard/admin/funding",
  FUNDING_VARIANT: "/dashboard/admin/funding",
  GEOGRAPHY: "/dashboard/admin/funding",
  PHYSICAL_FILE: "/dashboard/admin/funding",
  DOCUMENT_REQUIREMENT: "/dashboard/admin/funding",
};

function trustedTarget(url, baseUrl) {
  const target = webUrl(url);
  const origin = webUrl(baseUrl)?.origin;
  return target?.origin === origin && target?.pathname.startsWith("/dashboard/") ? target.href : null;
}

function reviewLinks(row, baseUrl) {
  const links = [];
  if (row.target?.url) links.push(row.target.url);
  if (row.projectVerification?.targetProjectUrl) links.push(row.projectVerification.targetProjectUrl);
  for (const candidate of row.lookup?.candidates ?? []) if (candidate.url) links.push(candidate.url);
  for (const candidate of row.projectVerification?.previousCandidates ?? []) if (candidate.url) links.push(candidate.url);
  const unique = [...new Set(links.map((url) => trustedTarget(url, baseUrl)).filter(Boolean))];
  if (unique.length) return unique.map((url) => ({ label: "FundPilot record/candidate", url }));
  const parent = trustedTarget(row.parentUrl, baseUrl);
  if (parent) return [{ label: "FundPilot parent record", url: parent }];
  const path = genericPaths[row.entityType];
  if (!path) return [];
  try {
    return [{ label: "FundPilot section", url: new URL(path, baseUrl).href }];
  } catch {
    return [];
  }
}

function dependencyRoots(id, byId, cache, visiting = new Set()) {
  if (cache.has(id)) return cache.get(id);
  if (visiting.has(id)) return [id];
  visiting.add(id);
  const row = byId.get(id);
  const dependency = row?.problems?.find((p) => p.code === "BLOCKED_DEPENDENCY");
  const roots = dependency?.dependencies?.length
    ? [...new Set(dependency.dependencies.flatMap((parentId) => dependencyRoots(parentId, byId, cache, visiting)))] : [id];
  visiting.delete(id);
  cache.set(id, roots);
  return roots;
}

function problemText(row) {
  const direct = (row.problems ?? []).find((problem) => problem.code !== "BLOCKED_DEPENDENCY") ??
    row.problems?.[0];
  return direct ? direct.code + ": " + direct.message : row.status;
}

export function formatMigrationReview(reports, { baseUrl, limit = 30 } = {}) {
  // plan and verify leave execution.json empty; use their read-only reconciliation instead.
  const executed = reports["execution.json"] ?? [];
  const rows = executed.length ? executed : (reports["reconciliation.json"] ?? []);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const isDependent = (row) => row.status === "BLOCKED" && row.problems?.length &&
    row.problems.every((problem) => problem.code === "BLOCKED_DEPENDENCY");
  const direct = rows.filter((row) => problems.has(row.status) && !isDependent(row));
  const dependent = rows.filter(isDependent);
  const isFileReview = (row) => ["UNAVAILABLE", "UNCONFIRMED", "UPLOAD_LIMIT"].includes(row.fileStatus);
  const fileReviews = direct.filter(isFileReview);
  const otherReviews = direct.filter((row) => !isFileReview(row));
  const safe = (value) => String(value ?? "").replace(/[\x00-\x1f\x7f-\x9f]/gu, " ").slice(0, 360);
  const linksFor = (row) => reviewLinks(row, baseUrl).slice(0, 4);
  const sourceIssue = (row) => row.sourceObjectId ?? row.id;
  const parts = [];
  if (direct.length || dependent.length) {
    parts.push("\nReview required (" + direct.length + " direct issue(s), " + dependent.length +
      " blocked dependent operation(s)):");
    // Reserve room for both identity issues and unavailable files on a large run.
    const fileCount = Math.min(fileReviews.length, Math.max(Math.floor(limit / 2), limit - otherReviews.length));
    const selected = [...otherReviews.slice(0, limit - fileCount), ...fileReviews.slice(0, fileCount)];
    for (const row of selected) {
      parts.push("- " + row.status + " " + row.entityType + " " + safe(sourceIssue(row)));
      if (row.file?.name) parts.push("  File  " + safe(row.file.name));
      parts.push("  " + safe(problemText(row)));
      const project = row.projectVerification;
      if (project) {
        parts.push("  Expected operator  " + safe(project.sourceOperatorKey) +
          (project.targetOperatorId ? " | FundPilot " + safe(project.targetOperatorId) : ""));
        parts.push("  Project exists  " + (project.projectExists === null ? "UNKNOWN" : project.projectExists ? "YES" : "NO") +
          " | Ownership confirmed  " + (project.ownershipConfirmed ? "YES" : "NO"));
        if (project.requiredAction) parts.push("  Required action  " + project.requiredAction);
      }
      const source = webUrl(row.file?.originalUrl ?? row.sourceUrl);
      if (source) parts.push("  Original URL  " + source.href);
      for (const link of linksFor(row)) parts.push("  " + link.label + "  " + link.url);
      const operatorUrl = trustedTarget(project?.expectedOperator?.url, baseUrl);
      if (operatorUrl) parts.push("  Expected FundPilot operator  " + operatorUrl);
    }
    if (direct.length > selected.length) parts.push("  … " + (direct.length - selected.length) + " more direct issues in issues.json.");
    if (dependent.length) {
      const byCause = new Map();
      const rootsById = new Map();
      for (const row of dependent) {
        const roots = dependencyRoots(row.id, byId, rootsById).filter((id) => id !== row.id);
        for (const key of roots.length ? roots : ["unresolved dependencies"]) byCause.set(key, (byCause.get(key) ?? 0) + 1);
      }
      const groups = [...byCause].sort((a, b) => b[1] - a[1]);
      for (const [cause, count] of groups.slice(0, limit)) {
        parts.push("- " + count + " BLOCKED dependent operation(s), root " + safe(cause));
      }
      if (groups.length > limit) parts.push("  … " + (groups.length - limit) + " more dependency roots in issues.json.");
    }
  }

  const withUnsupported = rows.filter((row) => row.unsupported?.length);
  const summary = reports["summary.json"];
  if (summary?.unsupportedFields || withUnsupported.length) {
    if (reports["mapping-losses.json"]) {
      parts.push("\nZachowane wartości źródłowe  " + summary.unsupportedFields +
        " pól · szczegóły w mapping-losses.json");
      return parts.join("\n");
    }
    parts.push("\nUnmapped/unsupported values (" + (summary?.unsupportedFields ?? "unknown") +
      " total; inspect conflicts.json before applying):");
    for (const row of withUnsupported.slice(0, limit)) {
      const fields = [...new Set(row.unsupported.map((entry) => entry.field ?? entry.code))];
      parts.push("- " + row.entityType + " " + safe(sourceIssue(row)) + "  " + safe(fields.join(", ")));
      for (const link of linksFor(row)) parts.push("  " + link.label + "  " + link.url);
    }
    if (withUnsupported.length > limit) parts.push("  ... more in conflicts.json.");
    const services = reports["conflicts.json"]?.retainedServices ?? [];
    if (services.length) {
      const labels = services.slice(0, limit).map((service) => safe(service.label ?? service.key));
      parts.push("- Service categories retained without a direct target mapping: " + labels.join(", ") +
        (services.length > limit ? " (+more in conflicts.json)" : ""));
    }
  }
  return parts.join("\n");
}
