# Burbot Portable JSON → FundPilot

The mapper reads a native `burbot-portable-*.json` export from the Firefox
extension and migrates eligible records into FundPilot drafts. It uses the
exported object and row keys, so a later export of selected objects can reuse
the same migration registry. The original Burbot database is unnecessary.

## First run

1. In Burbot choose **Eksportuj wszystkie dane JSON** or **Eksportuj zestaw**.
2. On the machine running Docker, create the runtime directories and put the
   JSON in `imports/`.

   ```sh
   mkdir -p imports migration-data downloads migration-output
   mkdir -m 700 -p .auth
   export FUNDPILOT_UID="$(id -u)" FUNDPILOT_GID="$(id -g)"
   ```

3. Use your existing authenticated `.auth/fundpilot.json`, or save a fresh
   Playwright session.
4. Build and review the plan.

   ```sh
   docker compose build
   docker compose run --rm mapper --input /input/burbot-portable.json --mode plan
   ```

The container selects the file automatically when exactly one supported Portable
v1 JSON is in `imports/`. Use the actual filename with `--input` for several
exports. Use `FUNDPILOT_URL` to select an alternate FundPilot origin and
`--namespace NAME` to keep different Burbot workspaces distinct. Use the same
namespace for subsequent exports of a workspace.

### Production write guard

`plan` and `verify` are read-only and do not require a write confirmation.
`apply` and `resume` target the configured `FUNDPILOT_URL`, which defaults
to **https://fundpilot.pl (production)**. Before writing to production, pass
`--confirm-production` explicitly, after verifying the intended input, target,
and `--namespace`. The shipped synthetic smoke-test fixture is always rejected
for production writes, even when confirmation is present.

For development, select an isolated FundPilot instance with `FUNDPILOT_URL`
and a session recorded for that instance; a namespace does **not** make a
production URL into a test environment.

```sh
# Read-only against production:
docker compose run --rm mapper --input /input/burbot-portable.json --mode plan

# Only for reviewed real data and with deliberate authorization:
docker compose run --rm mapper --input /input/burbot-portable.json \
  --mode apply --confirm-production
```

### Save or renew a session

On a machine with a graphical session, install Node.js 22.16 or newer and run the following commands.

```sh
npm ci
npm run browser:install
mkdir -m 700 -p .auth
umask 077
npm run auth:save -- 'https://fundpilot.pl/dashboard/admin/funding?view=institutions'
chmod 600 .auth/fundpilot.json
```

In the opened browser, sign in and open the operator administration page. Close
the browser to save `storageState`, then make the file available to Compose.
Use the equivalent URL for an alternate instance. Renew the session when the
mapper reports that the saved session is missing, expired or lacks access.
Playwright reads the file from a read-only mount.

### Apply, verify and resume

```sh
docker compose run --rm mapper --input /input/burbot-portable.json --mode apply
docker compose run --rm mapper --input /input/burbot-portable.json --mode verify
docker compose run --rm mapper --input /input/burbot-portable.json --mode resume
```

`plan` and `verify` perform read-only FundPilot discovery. In `apply` and
`resume`, a complete lookup must establish absence before creating an entity.
The mapper can continue with eligible independent records and fills details on
drafts it created. Conflicts on pre-existing records appear in the report for
manual review. For a prerequisite that still needs creation, `plan` reports
`WAITING` and `apply` resolves the child after the parent has been confirmed.

`migration-data/fundpilot.sqlite` stores the source keys and fingerprints,
observed target IDs and scopes, verified timestamps, and pending write
checkpoints. Keep this directory between runs. A second runner using that
directory stops while the first holds the database lock. After an interrupted
run, use `resume` with the same input. It searches FundPilot again before
continuing. A submit that may have succeeded but cannot be reconciled stays
blocked for manual review. A changed input under an existing identity appears
as `UPDATE_AVAILABLE`. The current workflow stops at saved drafts.

On completion, the mapper prints counts and writes `summary.json`, `plan.json`,
`conflicts.json`, `reconciliation.json`, `execution.json` and
`verification.json` under `migration-output/`. Review `conflicts.json` for
missing dependencies and source fields retained without a target equivalent.
The Portable source records and citation snapshots are in the local plan for
audit. Keep the report directory private. An exit code of 1 means the run
could not start or complete. Code 2 means at least one operation failed, or
verification found a blocked, ambiguous or different record.

### Recover physical files

The JSON contains URLs and evidence snapshots. It may omit the actual document
bytes. If a link is unavailable, put the original files in `imports/files/`
and run with `--local-files /input/files`. The mapper matches a unique filename
or a matching exported label with the file extension. It validates file format,
size and any recorded file checksum. Uploads use a SHA-256 filename, which lets
later lookups confirm the same verified upload within a target scope. Reports
retain the original filename and labels. Subsequent runs report cache reuse
when the same source identity and metadata match an intact local checksum.

When the Burbot file service is already running on your machine, you can
explicitly map the recorded loopback file URL to a reachable service with the following command.

```sh
docker compose run --rm mapper --mode apply --file-origin http://host.docker.internal:8765
```

Download responses and local files are limited to 25 MiB. The mapper also
checks FundPilot's accepted file types and verifies the uploaded identity from
its saved file controls.

## Scope of target mappings

| Area | What the mapper can verify |
| --- | --- |
| Operators, projects and recruitments | Operator names with recorded corroborating identifiers, projects owned by the selected operator, and recruitment identities with operator, project and official number or dated announcement. Lookup reports ambiguous results and incomplete UI lists per entity. |
| Recruitment conditions | The linked operator project, confirmed dates and times, official identifier, announcement link, recorded status options, eligibility and application text. Planned intervals and unsupported statuses are retained in the report. |
| Financing and geography | Existing service options, mapped applicant and size options, fixed rates, contributions and company or person caps. The mapper selects matching geography suggestions by name and code and verifies inclusion or exclusion chips. Ranges, unrecognized categories, unavailable service options and separate partner geographies go to review. |
| Files and requirements | Physical uploads, shown file metadata, linked original/source files, and no-template requirements with classification, condition, delivery stage, responsibility, signatures, evidence and source details. Controls that do not expose saved upload classification are flagged for verification. |
| Shared projects and project-wide terms | A shared identity requires explicit membership evidence in the UI. The recordings provide no safe shared-project creation action or project-wide conditions form. These values and relationships remain in the reports. |

An export with omitted relationships is treated as partial when a required
dependency is missing. Portable v1 carries no marker that guarantees an export
contains the entire workspace.

## Tests

```sh
npm ci
npm test
npm run browser:install
npm run test:browser
```

The browser suite uses synthetic data and a disposable UI fixture. It checks
the actual CLI and Playwright interactions for discovery, duplicate prevention,
draft saves, downloads, uploads, restarts and verification. GitHub Actions
runs that suite with the same Docker Compose image used for migrations.

An optional live smoke test performs read-only lookups against an explicitly
configured, authenticated FundPilot test account. Set `FUNDPILOT_LIVE_TEST=1`,
`FUNDPILOT_TEST_URL`, `FUNDPILOT_TEST_STORAGE_STATE`, and
`FUNDPILOT_TEST_IDENTITIES` before running `npm run test:live`. The identity
file is private and has an `operator`, `project`, and `recruitment` entry,
each with a known target `id` and `fields`. The operator fields use `name`
with `website`, `email` or `phone`. The project fields use `name` and
optional `code`. Recruitment fields use `name` and `official` or confirmed
`announcementUrl`, `startDate`, and `endDate`. The ordinary test suite uses
the fixture only.

## Original read-only planner

The committed-state planner and its tests remain available. It accepts a
local legacy snapshot or the local service when used for that workflow.

```sh
npm run migration:plan -- --state-file test/fixtures/synthetic-workspace.json --strict
npm run migration:plan -- --state-url http://127.0.0.1:8765/state --out migration-output
```

The original Codegen recordings are in `recordings/`. The native contract and
exporter are in `reterrr/extension`.
[Portable v1 contract](https://github.com/reterrr/extension/blob/main/docs/portable-import-v1.md)
