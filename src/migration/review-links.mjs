// Report actionable UI links without making extra remote requests or inventing object URLs.
// Only links to the configured FundPilot dashboard are trusted as target links.
const problems = new Set(["AMBIGUOUS", "BLOCKED", "FAILED", "UPDATE_AVAILABLE"]);
const genericPaths = {
  OPERATOR: "/dashboard/admin/funding?view=institutions",
  OPERATOR_PROJECT: "/dashboard/funding/library",
  SHARED_PROJECT: "/dashboard/funding/library",
  RECRUITMENT: "/dashboard/admin/funding",
  RECRUITMENT_CONDITIONS: "/dashboard/admin/funding",
  FUNDING_VARIANT: "/dashboard/admin/funding",
  GEOGRAPHY: "/dashboard/admin/funding",
  PHYSICAL_FILE: "/dashboard/admin/funding",
  DOCUMENT_REQUIREMENT: "/dashboard/admin/funding",
};

function trustedTarget(url, baseUrl) {
  try {
    const target = new URL(url);
    const origin = new URL(baseUrl).origin;
    return target.origin === origin && target.pathname.startsWith("/dashboard/") ? target.href : null;
  } catch {
    return null;
  }
}

function reviewLinks(row, baseUrl) {
  const links = [];
  if (row.target?.url) links.push(row.target.url);
  for (const candidate of row.lookup?.candidates ?? []) if (candidate.url) links.push(candidate.url);
  const unique = [...new Set(links.map((url) => trustedTarget(url, baseUrl)).filter(Boolean))];
  if (unique.length) return unique.map((url) => ({ label: "FundPilot record/candidate", url }));
  const path = genericPaths[row.entityType];
  if (!path) return [];
  try {
    return [{ label: "FundPilot section (not a confirmed record)", url: new URL(path, baseUrl).href }];
  } catch {
    return [];
  }
}

function dependencyRoots(id, byId, seen = new Set()) {
  if (seen.has(id)) return [id];
  seen.add(id);
  const row = byId.get(id);
  const dependency = row?.problems?.find((p) => p.code === "BLOCKED_DEPENDENCY");
  if (!dependency?.dependencies?.length) return [id];
  return [...new Set(dependency.dependencies.flatMap((parentId) => dependencyRoots(parentId, byId, new Set(seen))))];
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
  const direct = rows.filter((row) => problems.has(row.status) &&
    !row.problems?.some((problem) => problem.code === "BLOCKED_DEPENDENCY"));
  const dependent = rows.filter((row) => row.status === "BLOCKED" &&
    row.problems?.some((problem) => problem.code === "BLOCKED_DEPENDENCY"));
  const parts = [];
  if (direct.length || dependent.length) {
    parts.push("\nReview required (" + direct.length + " direct issue(s), " + dependent.length +
      " blocked dependent operation(s)):");
    for (const row of direct.slice(0, limit)) {
      parts.push("- " + row.status + " " + row.entityType + " " + row.id);
      parts.push("  " + problemText(row));
      for (const link of reviewLinks(row, baseUrl)) parts.push("  " + link.label + ": " + link.url);
    }
    if (direct.length > limit) parts.push("  ... " + (direct.length - limit) + " more direct issues in reports.");
    if (dependent.length) {
      const byCause = new Map();
      for (const row of dependent) {
        const roots = dependencyRoots(row.id, byId).filter((id) => id !== row.id);
        const key = roots.sort().join(", ") || "unresolved dependencies";
        byCause.set(key, (byCause.get(key) ?? 0) + 1);
      }
      for (const [cause, count] of byCause) {
        parts.push("- " + count + " BLOCKED dependent operation(s) — root: " + cause);
      }
    }
  }

  const withUnsupported = rows.filter((row) => row.unsupported?.length);
  const summary = reports["summary.json"];
  if (summary?.unsupportedFields || withUnsupported.length) {
    parts.push("\nUnmapped/unsupported values (" + (summary?.unsupportedFields ?? "unknown") +
      " total; inspect conflicts.json before applying):");
    for (const row of withUnsupported.slice(0, limit)) {
      const fields = [...new Set(row.unsupported.map((entry) => entry.field ?? entry.code))];
      parts.push("- " + row.entityType + " " + row.id + ": " + fields.join(", "));
      for (const link of reviewLinks(row, baseUrl)) parts.push("  " + link.label + ": " + link.url);
    }
    if (withUnsupported.length > limit) parts.push("  ... more in conflicts.json.");
    const services = reports["conflicts.json"]?.retainedServices ?? [];
    if (services.length) {
      const labels = services.slice(0, limit).map((service) => service.label ?? service.key);
      parts.push("- Service categories retained without a direct target mapping: " + labels.join(", ") +
        (services.length > limit ? " (+more in conflicts.json)" : ""));
    }
  }
  return parts.join("\n");
}
