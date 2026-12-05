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
| `MAPPER_FIREFOX_ORIGINS` | Unset | Comma-separated HTTPS origins you authorize for public Firefox retries after HTTP 401 or 403. |
| `FUNDPILOT_UPLOAD_MAX_MIB` | `25` | Conservative upload ceiling because the recorded UI does not disclose an authoritative maximum. Use 1–25 MiB on `fundpilot.pl`. An isolated instance can use up to 100 MiB if its limit has been verified. The mapper also checks the upload control's accepted file types. |

Burbot serves `GET /api/mapper/health`, `GET` and `HEAD /api/mapper/files/{fileId}`,
and the read-only, scoped `POST /api/mapper/dependencies` operation. It returns
only named file UUIDs or specific linked parent identities. The mapper sends
the token exclusively to this configured loopback origin. The [Burbot mapper
API contract](https://github.com/reterrr/extension/blob/main/docs/mapper-api.md)
describes the request and response fields.

### Visible browser and detailed progress logs

Playwright runs **headless by default**. For a live browser window on a
desktop machine with a graphical session, use `--headed`. Add `--verbose`
to see timestamped operations, list navigation, lookup outcomes, and file
preparation without exposing cookies, tokens, page HTML, or document bodies.

```sh
mkdir -p migration-output
npm start -- --input imports/burbot-portable-2026-12-03T19-10-09-667Z.json \
  --data migration-data --namespace workspace --mode reconcile \
  --headed --verbose --out migration-output/reconcile-visible \
  2>&1 | tee migration-output/reconcile-visible.log
```

To inspect only the recruitment catalogue (without parsing Portable input):

```sh
npm start -- --inspect-recruitments --headed --verbose \
  --auth .auth/fundpilot.json --out migration-output/inspect-visible \
  2>&1 | tee migration-output/inspect-visible.log
```

The verbose stream identifies each file/preflight/execution operation with
its index, type, source key, result, target ID and problem code. Browser
steps include `OPEN_FIRST_VERSION`, `EDITOR_CONFIRMED`, and `RESTORE_LIST`.
These logs may contain workspace identifiers and should be handled as
private metadata. Existing JSON reports are still written as before.

`--headed` works locally when Chromium can access your desktop display.
The standard Docker Compose image has no configured GUI display, so
`docker compose run ... --headed` needs separately configured X11/Wayland
forwarding. `reconcile` remains read-only against FundPilot but updates the
local SQLite registry. `--headed` and `--verbose` do not enable writes;
production `apply`/`resume` still require `--confirm-production`.

### Review links in terminal output

After `plan`, `reconcile`, `apply`, `verify` or `resume`, the CLI prints actionable
`AMBIGUOUS`, `FAILED`, `BLOCKED`, and `UPDATE_AVAILABLE` issues and
links to the relevant FundPilot record or candidate. If no exact record URL is
confirmed, the CLI labels the link as a **section** instead of pretending it
is a record. Dependency-only failures are grouped by their root issue;
normal `WAITING_FOR_PARENT` during `plan` is not treated as an error.

The terminal shows a bounded list of review links and original URLs of
unavailable files. `migration-output/issues.json` contains the complete list,
including an `unavailableFiles` array for automated review. The other reports
retain the original values and the detailed reconciliation.

For an ambiguous operator, inspect the candidate URLs in `issues.json`. To
confirm a candidate, put the original Portable operator key and the verified
FundPilot ID string in `imports/operator-map.json`, for example
`{"burbot-operator-key":"140"}`, and run a read-only plan.

```sh
docker compose run --rm mapper --mode plan --input /input/my-import.json \
  --operator-map /input/operator-map.json
```

The mapper checks that the selected operator is still discoverable with the
same normalized name. It stores the choice in the workspace registry for
future runs. An override that conflicts with a saved target is reported for
review and the saved mapping takes precedence.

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

### Inspect one project's owner

Use the saved FundPilot session in the mapper checkout. On a host with a
graphical session and the pinned Chromium installed, this command opens
project 34 in Chromium, inspects its saved data, and closes the browser.

```sh
npm start -- --inspect-project-owner 34 --headed --base-url https://fundpilot.pl \
  --auth .auth/fundpilot.json --out migration-output/inspect-project-34
```

In Compose, use `docker compose run --rm mapper --inspect-project-owner 34
--out /output/inspect-project-34` for the headless inspection. Both use a
read-only FundPilot session and skip the Portable export and migration
registry. Prepare the host browser with `npm ci` and
`npx playwright install chromium` if needed.

The inspector uses the existing project URL and observes the same-origin
GET responses initiated by that page. It examines JSON, Next.js Flight
models, and structured data embedded in the returned HTML. The report
`project-owner-34.json` contains sanitized endpoint paths, relevant field
paths, IDs, and evidence. It omits URL queries, credentials, cookies, headers
and raw response content. Field paths using `[field]` and endpoint paths
using `:segment` have had unrecognized names redacted.

Reconciliation can use explicit owner IDs in a saved project record bound
to the selected project ID. The inspector lists project-shaped form values
and ambiguous associations as observations for review. An inconclusive
inspection or conflicting evidence exits with status 2. A session or
navigation error exits with status 1 and describes the error in the report.

### Inspect the recruitment catalogue

If multiple recruitments fail with generic `LOOKUP_FAILED`, inspect the shared
recruitment list without a full Portable migration:

```sh
npm start -- --inspect-recruitments --headed --auth .auth/fundpilot.json \
  --out migration-output/inspect-recruitments
```

This is read-only and does not open the migration registry. The report
`recruitment-catalogue.json` contains the failing list stage and a sanitized
error type, or the number of records enumerated. Raw Playwright
exception messages, credentials, and server response bodies are not saved.

### Map-file migration and enrichment

`--map-file PATH` accepts a schema version 1
`burbot-fundpilot-identity-map` in all five migration modes. The map binds
Portable source keys in `entities.operators`, `entities.projects`, and
`entities.recruitments` to candidate FundPilot IDs. It declares the origin,
namespace and original Portable digest, and retains its catalogue snapshot
and review conflicts. A row with `targetId: null` is eligible for creation
after lookup. Keep authentication in `.auth/fundpilot.json`.

The mapper checks a candidate's current record, identity and relationships.
A saved SQLite binding or uncertain write takes precedence. A conflicting
unresolved map binding blocks that identity and its dependents. An explicit
`--operator-map` or reviewed `--project-map` takes precedence over a
snapshot hint, subject to existing registry and owner checks. Importing a
new Portable revision keeps the original snapshot provenance and checks
all mapped source keys and relationships against the current export.

Duplicate tolerance allows a new correctly owned record after a complete
lookup leaves no safe match. A stale or wrong-owner hint appears in
`map-reconciliation.json`. A recruitment can be linked to its verified
project when the saved project link is empty and the editor can save a
draft. A populated link to a different project remains protected. SQLite
checkpoints protect against duplicate creates and uploads after an
interrupted run. Keep the same registry and namespace for every retry.

Map-file writes use verified existing editors to update source-provided
values and to add or update scoped funding, geography and documents.
Omitted source values and unrelated target rows are preserved. The planned
project-to-recruitment inheritance and financing policy still apply.
The recorded project library exposes project creation and selection. Direct
edits to an existing project title are reported as an unsupported update.
Fields and rows unavailable through a supported draft editor are reported
in `issues.json` and `mapping-losses.json`.

Place the map and Portable export in `imports/`. Use the original
`migration-data/` directory and the authenticated session for reconciliation.
An offline plan shows the input map and planned actions with zero live
verifications.

```sh
portable_path='/input/burbot-portable-2026-12-04T16-35-45-142Z-docx-fixed(2).json'
docker compose build
docker compose run --rm mapper --mode plan --input "$portable_path" --map-file /input/map-file.json
docker compose run --rm mapper --mode reconcile --input "$portable_path" --map-file /input/map-file.json
```

Review the stale mappings, pending checkpoints, and draft eligibility.
Once production writes are authorized, apply the reviewed migration and
verify the results.

```sh
docker compose run --rm mapper --mode apply --confirm-production \
  --input "$portable_path" --map-file /input/map-file.json
docker compose run --rm mapper --mode verify \
  --input "$portable_path" --map-file /input/map-file.json
```

Use `resume` with the same input, map, and registry to finish an interrupted
write run. Compose mounts `/input` read-only. The mapper atomically exports
`/output/map-file.updated.json` by default. Use `--map-output PATH` to
select a separate path on a writable mount. Only current verified target
IDs are learned. Child rows without a stable target ID retain a logical
reference. To adopt a reviewed export from the host, back up your existing
map first.

```sh
cp -p imports/map-file.json imports/map-file.before-update.json &&
cp migration-output/map-file.updated.json imports/map-file.json
```

### Apply, verify and resume

For an interrupted production migration, complete [production project reconciliation](#production-project-reconciliation)
before running a write mode.

```sh
docker compose run --rm mapper --input /input/burbot-portable.json --mode verify
# For a first apply after reviewing the plan
docker compose run --rm mapper --input /input/burbot-portable.json --mode apply --confirm-production
```

`plan` is the default. `plan`, `reconcile` and `verify` perform read-only FundPilot discovery.

#### Optional maximum conditional funding rate

Use `--funding-rate-policy maximum-conditional` to fill FundPilot's single numeric
refund percentage with the **highest valid rate recorded in the Portable export**
(prefer its explicit `refund_percent_max`, otherwise the highest other supplied
percentage). This is an explicit opt-in; the default `strict` policy still blocks
conditional funding rates. The mapper **does not claim that every applicant is
entitled to the selected rate**. It prefixes the FundPilot notes with a warning
that the number is an upper/conditional figure (`do N%`), carries over the other
source percentages and eligibility conditions, and retains the original values
in the mapping report.

Missing, invalid or mutually contradictory rates remain blocked. Selecting this
policy does not bypass operator, project, recruitment, document or ownership checks.
A numeric maximum may influence FundPilot calculations; review the target's
interpretation before using it as a guaranteed refund percentage.

```sh
npm start -- --input imports/my-import.json --data migration-data \
  --namespace workspace --mode reconcile \
  --funding-rate-policy maximum-conditional \
  --out migration-output/reconcile-maximum
```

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
directory stops while the first holds the database lock. A project submit
gets a checkpoint before the click. When a project response exposes its
library URL, the mapper records the ID before reopening the catalogue.
It verifies ownership using a matching resource paired with its library URL
in a successful response, explicit owner IDs on saved project options, or an
owner link on the saved project. The catalogue name and ID establish existence. A reviewed mapping
can confirm an association when FundPilot exposes no owner. The operator
control in the creation form is excluded from verification.

A submit whose identity or ownership remains uncertain stays pending in the
registry. `apply` and `resume` search again before starting the write phase
and stop there if any previous project write in the same namespace remains
pending. A changed input under an existing identity appears as
`UPDATE_AVAILABLE`. The workflow stops at saved drafts.

On completion, the mapper prints counts and writes `summary.json`, `plan.json`,
`conflicts.json`, `reconciliation.json`, `execution.json`,
`verification.json`, `issues.json`, `mapping-losses.json` and
`effective-recruitments.json` under `migration-output/`.
`summary.json` counts mapping completeness independently of operation status.
`FULL` means the mapper has a complete representation. `PARTIAL` covers
retained fields, skipped distinctions and a financing proposal kept for review.
`BLOCKED` means a required source or target value, relationship or identity
could not be confirmed. A representative rate can have completeness `PARTIAL`
and operation status `BLOCKED`. A representable operation can be `WAITING` on
an entity scheduled for creation.

`effective-recruitments.json` shows the exact source rows and scalar origins
used to build each recruitment. `mapping-losses.json` records original values,
selected target fields or proposed values, conversion rules, source and target
links when available, and standalone data without a verified recruitment.
Use `issues.json` to investigate unresolved operations and dependencies.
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
SHA-256 for that source. When both ordinary HTTP and local recovery fail and
HTTP returned 401 or 403, the mapper can retry the original URL using a fresh
Playwright Firefox context for an explicitly authorized HTTPS origin.
Firefox performs the GET without credentials or redirects. The mapper checks
the public DNS addresses, media type, format, size and digest through the
same file pipeline used for ordinary downloads. Documents that require a
signed-in browser remain for review with their original URLs.

```sh
MAPPER_FIREFOX_ORIGINS=https://rarr.rzeszow.pl docker compose run --rm mapper \
  --input /input/my-import.json --mode plan
```

A `WITHOUT_OPERATOR_TEMPLATE` requirement stays logical. It links an
available file only when the source explicitly links it as evidence. A
missing original prevents writing its template requirement and the failed
upload. Other requirements and recruitment details can continue.

### Production project reconciliation

1. Stop other mapper runs and use the checkout with this fix. Keep the
   original Portable export, authenticated storage state, FundPilot origin,
   database mount and namespace. These commands use the default namespace
   from the original production run. Back up the registry while the mapper
   is stopped, then build and run read-only reconciliation.

   ```sh
   test -s migration-data/fundpilot.sqlite &&
   mkdir -p migration-output &&
   registry_backup="$(mktemp -d migration-output/registry-backup.XXXXXX)" &&
   cp -a migration-data/. "$registry_backup/" &&
   export FUNDPILOT_URL=https://fundpilot.pl &&
   docker compose build &&
   docker compose run --rm mapper \
     --input /input/burbot-portable-2026-12-03T19-10-09-667Z.json \
     --data /data --namespace workspace --mode reconcile \
     --out /output/reconcile-production
   ```

   Reconciliation only reads FundPilot and updates the local registry and
   reports. Review `migration-output/reconcile-production/issues.json` for
   candidate links, the expected operator, observed ownership evidence and
   any conflicts. `summary.json` lists all pending project attempts in
   `projectReconciliation.pendingWrites`, including attempts omitted from
   the input. Exit code 2 means at least one project write is still pending,
   a supplied mapping could not be verified, or a lookup failed.
   The same output directory contains `project-map.review.json` with
   proposed rows for pending project writes. Each row has `confirmed: false`.
   A blank target ID needs review of the candidates or a fresh lookup.
2. Resolve each pending association. If FundPilot exposes no owner on the
   project, independently verify the association with a FundPilot
   administrator or a saved FundPilot record that identifies both IDs. Use
   the verified IDs and exact Burbot keys in `imports/project-map.json`.
   Copy only the rows you verified from `project-map.review.json` and set
   `confirmed` to `true` in those rows. Example values below come from a fixture.

   ```json
   [
     {
       "sourceProjectKey": "grant-r16",
       "sourceOperatorKey": "arleg-fixture",
       "targetOperatorId": "8101",
       "targetProjectId": "8201",
       "confirmed": true
     }
   ]
   ```

   ```sh
   docker compose run --rm mapper \
     --input /input/burbot-portable-2026-12-03T19-10-09-667Z.json \
     --data /data --namespace workspace --mode reconcile \
     --project-map /input/project-map.json --out /output/reconcile-production
   ```

   The mapper checks the Burbot main operator, the independently resolved
   FundPilot operator, and that the specified project is in the catalogue
   with a corroborating name or code. A conflict with saved IDs, another
   source's claim, or FundPilot ownership evidence blocks the association.
   If the operator itself is ambiguous, resolve it with the same read-only
   command and the reviewed `--operator-map` described above. If you cannot
   verify a pending association, keep it pending and investigate using the
   evidence and links in the report.
3. Resume only after the read-only run succeeds,
   `projectReconciliation.pendingWrites` is empty in `summary.json`, and
   you have reviewed the remaining issues. The mapper reuses verified
   projects and looks for recruitment drafts before creating any. A source
   `RECRUITMENT_PROJECT_SCOPE_MISMATCH` still requires a source correction.

   ```sh
   docker compose run --rm mapper \
     --input /input/burbot-portable-2026-12-03T19-10-09-667Z.json \
     --data /data --namespace workspace --mode resume --confirm-production \
     --out /output/resume-production
   docker compose run --rm mapper \
     --input /input/burbot-portable-2026-12-03T19-10-09-667Z.json \
     --data /data --namespace workspace --mode verify \
     --out /output/verify-production
   ```

Before and after for a fixture project with a legacy write checkpoint.
The catalogue exposes the project's ID and name.

```text
Before
  FAILED OPERATOR_PROJECT grant-r16
  WRITE_UNCONFIRMED
  BLOCKED RECRUITMENT round-r16

After read-only reconciliation
  AMBIGUOUS OPERATOR_PROJECT grant-r16
  PROJECT_OWNER_UNCONFIRMED
  Expected operator  arleg-fixture | FundPilot 8101
  Project exists  YES | Ownership confirmed  NO
  Required action  Verify project ownership and record the confirmed association.
  FundPilot record/candidate  https://fixture.example/dashboard/funding/library?programId=8201

After read-only reconciliation with the verified mapping
  Project verification  Existing and verified 1 | Pending writes 0
  Recruitment readiness  Ready after parent recovery 1
```

## Scope of target mappings

| Area | What the mapper can verify |
| --- | --- |
| Operators, projects and recruitments | Name, organizational website, primary email and phone. Existing operators require a corroborating website or contact, an already verified mapping, or an explicit candidate confirmation. NIP and extra contacts stay in provenance. The main `GLOWNY` operator owns the project. Additional operators stay in the source relationships. |
| Recruitment conditions | The verified operator project, exact dates, optional exact times and official identifier, announcement link, recorded status options, closing rules, eligibility and application text. Planned date windows are retained as source values. |
| Financing | Existing service options, supported applicants and company sizes, a verified fixed rate, supported contribution forms and original company/person caps. A proposed rate follows explicit exact, base, standard, minimum, average and maximum values in that order. The report preserves other percentages, conditions and limits with a Polish note. A non-universal rate stays a proposal because the target number can affect grant calculations. |
| Geography | Exact FundPilot autocomplete name and TERYT identities, with inclusion and exclusion kept distinct. A small GUS-derived crosswalk covers whole-voivodeship NUTS 2 records. Split NUTS regions and unrepresentable partner scopes stay available for review. [GUS reference](https://stat.gov.pl/statystyka-regionalna/jednostki-terytorialne/system-kts/jednostki-kts-i-ich-symbole/) |
| Files and requirements | Physical uploads, available classification, original and evidence links, and logical requirements with the source classification, conditions, stages, responsibility, signatures and source details. Shared bytes are reused when the target scope exposes the verified file ID. |

### Project inheritance

The explicit project reference supplies defaults for eligibility, application
instructions, financing and other shared conditions. An explicit recruitment
value wins over the corresponding default. For financing and logical
documents, a row with the same stable key overrides its project counterpart.
Other rows merge by their business terms, geographic scope, or file identity.
The effective report records each selected, equivalent and overridden source.
Project documents are inherited by linked recruitments. An operator template
is eligible only when its original file is independently present in the
same main operator's linked project or recruitment. A project without
recruitments and an operator document without verified placement keep their
details in the reports.

An omitted parent can be recovered when the input still explicitly references it
and includes a workspace revision and fingerprint that match the running DB
service. Recovery uses parent identity fields, operator links and service
options; it never replaces business values supplied in the JSON. Legacy exports
without the receipt still resolve their included records and referenced files.
If an older or exact-selection export lacks a verifiable relationship, re-export
the selection with its dependencies. The mapper never enumerates the workspace
to infer a migration scope.

### Read-only comparison

The same three-object fixture was planned against a disposable FundPilot
instance with an existing operator and project, a missing SQLite template,
and two project financing variants.

| Operation status | Before | With inheritance and best-effort mapping |
| --- | ---: | ---: |
| Existing | 2 | 2 |
| New | 0 | 1 |
| Waiting for parent | 0 | 8 |
| Blocked | 11 | 3 |
| Failed | 1 | 0 |

Both plans had 14 operations and made zero FundPilot writes. The updated plan
classifies 8 operations as fully representable, 4 as partial and 2 as
blocked. The recruitment is new and its inherited instructions, fixed-rate
variant and two logical documents wait for it. The missing file and its
template stay blocked. The source's maximum of 80% remains a partial
financing proposal and its write is blocked.

## Tests

```sh
npm ci
npm test
npm run browser:install
npm run test:browser
npm run test:firefox
```

The browser suite uses synthetic data and a disposable UI fixture. It checks
the actual CLI and Playwright interactions for discovery, duplicate prevention,
draft saves, downloads, uploads, restarts and verification. The Firefox
test uses a disposable HTTPS fixture and verifies that a 403 can be recovered
without transferring cookies. It also checks media type, file bytes, length
and digest. Run it locally with OpenSSL installed. GitHub Actions runs the
browser suites with the same Docker image used for migrations.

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
