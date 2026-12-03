# Burbot Portable JSON → FundPilot

Supply one native Burbot Portable v1 JSON export. The mapper builds a migration
plan from its object and row keys, resolves accessible documents, and looks up
the corresponding FundPilot records. Eligible writes create or complete drafts.
Keep the migration registry between exports of the same workspace.

## First run

1. In Burbot export the desired selection and its parents as Portable v1. The
   workspace View export includes dependencies. **Eksportuj zestaw** exports
   only the displayed selection, so include its related objects if it omits
   their references. Put the resulting JSON in `imports/`.
2. On the Linux Docker host, start the DB service if your selection references
   SQLite uploads. Generate a shared token once and set it in both shells or
   in each repository's private `.env` file.

   ```sh
   # In the Burbot Firefox extension checkout
   npm install
   export BURBOT_MAPPER_TOKEN="$(openssl rand -hex 32)"
   npm run db
   ```

   Start with the service bound to `127.0.0.1:8765`. Compose uses Linux host
   networking so the container can reach that loopback address. Run both
   processes on the same host with a Docker Engine configuration that shares
   the host network namespace. The container runs as your user with dropped
   capabilities and publishes no ports. Leave the DB service on loopback. With
   rootless Docker owned by your login, set `FUNDPILOT_UID=0` and
   `FUNDPILOT_GID=0` to map the container user to your host login, and use an
   Engine version that supports sharing the host network namespace.
3. In the mapper checkout, create its runtime directories and reuse the token
   from step 2. A public-document-only export can run without the DB service.

   ```sh
   mkdir -p imports migration-data downloads migration-output
   mkdir -m 700 -p .auth
   export FUNDPILOT_UID="$(id -u)" FUNDPILOT_GID="$(id -g)"
   ```

4. Use your existing authenticated `.auth/fundpilot.json`, or save a fresh
   Playwright session.
5. Build and review the plan.

   ```sh
   docker compose build
   docker compose run --rm mapper --input /input/my-import.json --mode plan
   ```

The container selects the file automatically when exactly one supported Portable
v1 JSON is in `imports/`. Use the actual filename with `--input` for several
exports. Use `FUNDPILOT_URL` to select an alternate FundPilot origin and
`--namespace NAME` to keep different Burbot workspaces distinct. Use the same
namespace for subsequent exports of a workspace. AI Import v1 goes through
Burbot's canonical import and evidence review first. It can describe partial
updates whose omitted values depend on review and the existing workspace.
Approve the intended records in Burbot and export them as Portable v1 before
running the mapper.

### Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `BURBOT_MAPPER_TOKEN` | Unset | Shared 32–256 character URL-safe bearer token. Set the same value on the DB service and mapper. |
| `BURBOT_MAPPER_URL` | `http://127.0.0.1:8765` | Loopback Burbot DB origin. `--file-origin` sets the same option for a single run. |
| `FUNDPILOT_URL` | `https://fundpilot.pl` | Target origin. Select an isolated FundPilot instance for fixture runs. |
| `FUNDPILOT_UID`, `FUNDPILOT_GID` | `1000`, `1000` | Host user and group that own the input, session and output mounts. |
| `MAPPER_DOWNLOAD_MAX_MIB` | `100` | Verified source download and cache limit, from 1 to 100 MiB. |
| `MAPPER_FILE_TIMEOUT_MS` | `30000` | Timeout per transfer attempt, from 250 to 300000 ms. |
| `FUNDPILOT_UPLOAD_MAX_MIB` | `25` | Conservative upload ceiling because the recorded UI does not disclose an authoritative maximum. Use 1–25 MiB on `fundpilot.pl`. An isolated instance can use up to 100 MiB if its limit has been verified. The mapper also checks the upload control's accepted file types. |

Burbot serves `GET /api/mapper/health`, `GET` and `HEAD /api/mapper/files/{fileId}`,
and the read-only, scoped `POST /api/mapper/dependencies` operation. It returns
only named file UUIDs or specific linked parent identities. The mapper sends
the token exclusively to this configured loopback origin. The [Burbot mapper
API contract](https://github.com/reterrr/extension/blob/main/docs/mapper-api.md)
describes the request and response fields.

### Review links in terminal output

After `plan`, `apply`, `verify` or `resume`, the CLI prints actionable
`AMBIGUOUS`, `FAILED`, `BLOCKED`, and `UPDATE_AVAILABLE` issues and
links to the relevant FundPilot record or candidate. If no exact record URL is
confirmed, the CLI labels the link as a **section** instead of pretending it
is a record. Dependency-only failures are grouped by their root issue;
normal `WAITING_FOR_PARENT` during `plan` is not treated as an error.

The terminal shows a bounded list of review links and original URLs of
unavailable files. `migration-output/issues.json` contains the complete list,
including an `unavailableFiles` array for automated review. The other reports
retain the original values and the detailed reconciliation.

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
docker compose run --rm mapper --input /input/burbot-portable.json --mode apply --confirm-production
docker compose run --rm mapper --input /input/burbot-portable.json --mode verify
docker compose run --rm mapper --input /input/burbot-portable.json --mode resume --confirm-production
```

`plan` is the default. `plan` and `verify` perform read-only FundPilot discovery.
`apply` and `resume` require `--confirm-production` on `fundpilot.pl`. The
shipped smoke fixture and inputs marked `synthetic: true` or `fixture: true`
are rejected on that domain even with confirmation. A namespace scopes the
local registry. Use a separate FundPilot origin for testing.

In `apply` and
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
`conflicts.json`, `reconciliation.json`, `execution.json`,
`verification.json` and `issues.json` under `migration-output/`. Review `issues.json` for
missing dependencies and source fields retained without a target equivalent.
The Portable source records and citation snapshots are in the local plan for
audit. Keep the report directory private. An exit code of 1 means the run
could not start or complete. Code 2 means at least one operation failed, or
verification found a blocked, ambiguous or different record.

### Document resolution

The mapper checks the content-addressed cache first when the export declares a
SHA-256 or the registry has verified bytes for the same immutable Burbot upload
UUID. It fetches SQLite-backed files from the local service and downloads public
HTTP(S) attachments directly. Unpinned public URLs are fetched again on a new run
so changed documents can be detected. The mapper streams at most two transfers
in parallel and validates size, format and available checksums before promoting
completed downloads into `downloads/`.

An optional `--local-files /input/files` recovery directory accepts an exact
original filename only when its bytes match a declared or previously verified
SHA-256 for that source. Authenticated external URLs appear in the report for
review in the authorized browser. The mapper has no Firefox session bridge. A
`WITHOUT_OPERATOR_TEMPLATE` requirement stays logical and only uses files that
the source explicitly links as evidence.

Example from a read-only review of the ownership case represented in the fixture

```text
BURBOT → FUNDPILOT MIGRATION

Input my-import.json | plan | 3 objects | 11 operations
Files  Burbot SQLite 1 | Remote URLs 0 | Cache 0 | Local recovery 0 | Requiring review 0

- AMBIGUOUS OPERATOR_PROJECT grant-r16
  AMBIGUOUS: Could not uniquely confirm the operator-specific project and its owning operator.
  FundPilot record/candidate  https://fundpilot.pl/dashboard/funding/library?programId=27
```

## Scope of target mappings

| Area | What the mapper can verify |
| --- | --- |
| Operators, projects and recruitments | Operator names with recorded corroborating identifiers, projects owned by the selected operator, and recruitment identities with operator, project and official number or dated announcement. Lookup reports ambiguous results and incomplete UI lists per entity. |
| Recruitment conditions | The linked operator project, confirmed dates and times, official identifier, announcement link, recorded status options, eligibility and application text. Planned intervals and unsupported statuses are retained in the report. |
| Financing and geography | Existing service options, mapped applicant and size options, fixed rates, contributions and company or person caps. The mapper selects matching geography suggestions by name and code and verifies inclusion or exclusion chips. Ranges, unrecognized categories, unavailable service options and separate partner geographies go to review. |
| Files and requirements | Physical uploads, shown file metadata, linked original/source files, and no-template requirements with classification, condition, delivery stage, responsibility, signatures, evidence and source details. Controls that do not expose saved upload classification are flagged for verification. |
| Shared projects and project-wide terms | A shared identity requires explicit membership evidence in the UI. The recordings provide no safe shared-project creation action or project-wide conditions form. These values and relationships remain in the reports. |

An omitted parent can be recovered when the input still explicitly references it
and includes a workspace revision and fingerprint that match the running DB
service. Recovery uses parent identity fields, operator links and service
options; it never replaces business values supplied in the JSON. Legacy exports
without the receipt still resolve their included records and referenced files.
If an older or exact-selection export lacks a verifiable relationship, re-export
the selection with its dependencies. The mapper never enumerates the workspace
to infer a migration scope.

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
