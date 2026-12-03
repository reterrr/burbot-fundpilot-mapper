# Burbot to FundPilot migration planner

This CLI prepares a one-time migration plan from Burbot's committed workspace. It reads a version 1 state snapshot from SQLite through Burbot's `GET /state` endpoint or from a local JSON file. It writes the proposed operations and validation results locally. FundPilot identities and mappings are pending verification.

## Run

Use Node.js 20 or newer.

```sh
npm ci
npm test
npm run migration:plan -- --strict
```

The default endpoint is `http://127.0.0.1:8765/state`. Set `BURBOT_STATE_URL` or pass `--state-url` to use another endpoint. An explicit URL takes precedence over the environment variable. A file run reads the snapshot directly.

```sh
npm run migration:plan -- --state-url http://127.0.0.1:8765/state --out migration-output
npm run migration:plan -- --state-file snapshots/workspace.json --strict
```

The default output directory is `migration-output/`. `plan.json` contains the proposed operations, source identifiers, dependencies, and issue details. `summary.json` contains counts and the source revision. Strict mode writes both reports and exits with status 1 when blocking issues exist. Review items and pending external lookups permit a successful strict run. Reader and output errors exit with status 1 in either mode.

The terminal summary contains counts. Keep reports, snapshots, downloads, and session files in the ignored directories. The planner creates reports with owner-only permissions on POSIX systems because the plan can contain business and contact details.

### Synthetic example

```sh
npm run migration:plan -- --state-file test/fixtures/synthetic-workspace.json --strict
```

The fixture produces two operator identities from three source operator records, one project with two operator-specific project operations, two recruitments, two funding variants, and one physical file used by two of the three document requirements. Two requirements are without operator templates. It reports one duplicate candidate group and zero missing references or blockers.

Example excerpt from `plan.json` with the payload shortened for display.

```json
{
  "id": "document_requirement:requirement-form",
  "entityType": "DOCUMENT_REQUIREMENT",
  "sourceObjectId": "round-demo",
  "sourceRowId": "requirement-form",
  "operationType": "CREATE_CANDIDATE",
  "dependencies": ["physical_file:file-demo", "recruitment:round-demo"],
  "requiredData": {
    "label": "Wzór zgłoszenia",
    "fulfillmentMode": "OPERATOR_TEMPLATE"
  },
  "payload": {
    "requirement": "CONDITIONAL",
    "condition": "Gdy wniosek składa pełnomocnik.",
    "originalFileSourceId": "file-demo",
    "signatureRequirement": "REQUIRED_FILE"
  },
  "validationWarnings": [],
  "blockingConflicts": []
}
```

### Container

The Dockerfile builds a Node image for the planner. The pinned Playwright development dependency supports the existing recordings. Mount the snapshot and an output directory, or set a state URL that the container can reach.

```sh
docker build -t burbot-fundpilot-mapper .
mkdir -p migration-output
docker run --rm --user "$(id -u):$(id -g)" \
  -v "$(pwd)/test/fixtures/synthetic-workspace.json:/input/workspace.json:ro" \
  -v "$(pwd)/migration-output:/output" \
  burbot-fundpilot-mapper node src/cli.mjs --state-file /input/workspace.json --out /output --strict
```

## Plan order and operation types

Operators come first, followed by operator-specific projects and optional shared program relationships, recruitments, recruitment conditions, funding and geography, physical files, and logical requirements. A dependency always refers to an earlier operation. A missing source reference is recorded as a blocker. Operations that depend on a blocked operation also become blocked.

| Type | Meaning |
| --- | --- |
| `CREATE_CANDIDATE` | The recorded source data can form a candidate payload for a later stage. |
| `REQUIRES_EXTERNAL_LOOKUP` | Check FundPilot for an existing identity and record its ID or an ambiguous result. |
| `REVIEW_REQUIRED` | The source data or target form mapping needs a decision. |
| `BLOCKED` | Resolve a source conflict, missing relationship, or blocked prerequisite. |

## Mapping assumptions

The source adapter follows the committed workspace model in `reterrr/extension`. The target assumptions come from the ten recordings in `recordings/`, especially operator and recruitment creation (`01`–`02`), operator projects (`05`–`06`), conditions (`07`), and documents (`08`–`09`). The remaining recordings show search and navigation for a later lookup stage.

| Area | Planner behavior and open questions |
| --- | --- |
| Operator identity | Ten-digit NIP format and compatible names can group Burbot aliases. Name matches stay separate for review. Conflicting names for the same NIP are blockers. NIP checksums, FundPilot matches, and placement for extra contacts need verification. Every alias retains its ID, source, and contacts. |
| Project scope | One Burbot project can yield an operator-specific document project for each operator. A cross-operator grouping is an optional review item with its own operation and dependency list. The relationship between the target program selected on the conditions form and any existing shared grouping needs confirmation. |
| Recruitment | The main operator selects the candidate operator project. Additional operators remain in the payload for mapping review. The stored `source_number` is the proposed official number. The external name, sequence, and year stay separate. Exact dates and times come from explicit exact fields. Planned and legacy interval information stays in separate fields. FundPilot status, closing-method vocabulary, and placement of planned bounds need verification. |
| Funding | Every stored variant and its source fields are retained with the service category link, recorded applicant category, company size, rates, contributions, caps, and notes. Confirm the form's applicant categories, service types, support for multiple rates, and cap semantics. Legacy object-level rates remain on the parent and need review alongside the variants. |
| Geography | Inclusion and exclusion, operator scope, canonical name, TERYT, and NUTS are retained. Legacy identities and unscoped rows are marked for review. Confirm how the recorded FundPilot area fields can carry coded and operator-specific geography. |
| Documents | Physical sources retain stable file IDs and their original URLs. Logical requirements keep classification, signatures, conditions, responsibility, evidence, and version metadata. No-template requirements may refer to a real file as supporting evidence. Review future file placement for shared projects, no-template workflow options, and target file versions. For an older requirement with missing fulfillment mode, the planner records a tentative mode based on the original-file link. |

Rows without stored IDs use deterministic keys based on available source identity or row content. Those keys identify plan rows and supplement the Burbot ID fields. Source duplicate groups count separately from the grouped operator identities in the summary.

## Next task

Implement a read-only FundPilot lookup that resolves candidate operator, operator-project, and recruitment IDs or records multiple matches. Use those results to confirm program grouping and validate funding, geography, and document placement before implementing migration writes.
