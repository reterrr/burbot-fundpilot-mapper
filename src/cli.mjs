import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { readBurbotState } from "./burbot/state-reader.mjs";
import { buildMigrationPlan } from "./migration/planner.mjs";

const countLabels = {
  operators: "Operators",
  sourceOperators: "Source operator records",
  projects: "Projects",
  operatorProjects: "Operator-specific project operations",
  recruitments: "Recruitments",
  fundingVariants: "Funding variants",
  physicalFileSources: "Physical file sources",
  documentRequirements: "Document requirements",
  requirementsWithoutTemplates: "Requirements without templates",
  duplicateCandidates: "Duplicate candidates",
  missingReferences: "Missing references",
  blockingMappingIssues: "Blocking mapping issues",
};

const usage = `Usage: npm run migration:plan -- [--state-url URL | --state-file PATH] [--out DIR] [--strict]

The default endpoint is http://127.0.0.1:8765/state. Set BURBOT_STATE_URL to override it.
Reports are written to migration-output/ unless --out is supplied.
Strict mode writes both reports and exits with status 1 when blocking issues exist.`;

async function writeReports(directory, reports) {
  let temporary;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    temporary = await mkdtemp(join(directory, ".planner-"));
    const files = Object.entries(reports);
    for (const [name, value] of files) {
      await writeFile(join(temporary, name), `${JSON.stringify(value, null, 2)}\n`, {
        mode: 0o600,
      });
    }
    for (const [name] of files) await rename(join(temporary, name), join(directory, name));
  } catch {
    throw new Error("Could not write the migration reports to the output directory.");
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function main() {
  let options;
  try {
    ({ values: options } = parseArgs({
      options: {
        "state-url": { type: "string" },
        "state-file": { type: "string" },
        out: { type: "string", default: "migration-output" },
        strict: { type: "boolean" },
        help: { type: "boolean" },
      },
    }));
  } catch {
    throw new Error("Invalid planner options. Run npm run migration:plan -- --help for usage.");
  }
  if (options.help) {
    console.log(usage);
    return;
  }
  const stateUrl = options["state-url"];
  const stateFile = options["state-file"];
  if (stateUrl !== undefined && stateFile !== undefined) {
    throw new Error("Choose either --state-url or --state-file for this run.");
  }
  if (!options.out.trim()) throw new Error("--out requires a directory path.");
  const directory = resolve(options.out);
  const state = await readBurbotState({ stateFile, stateUrl });
  if (stateFile !== undefined) {
    const [snapshotPath, outputPath] = await Promise.all([
      realpath(stateFile).catch(() => resolve(stateFile)),
      realpath(directory).catch(() => directory),
    ]);
    if (["plan.json", "summary.json"].some((name) => snapshotPath === join(outputPath, name))) {
      throw new Error(
        "Choose an output directory that keeps the source snapshot separate from the reports.",
      );
    }
  }
  const { plan, summary } = buildMigrationPlan(state);
  await writeReports(directory, { "plan.json": plan, "summary.json": summary });

  console.log(`Burbot migration plan for revision ${summary.source.revision}`);
  for (const [key, label] of Object.entries(countLabels))
    console.log(`${label}: ${summary.counts[key]}`);
  console.log("Wrote plan.json and summary.json.");
  if (options.strict && summary.counts.blockingMappingIssues > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
