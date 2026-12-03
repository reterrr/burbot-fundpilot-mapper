import { readFile, readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { createHash } from "node:crypto";
import { normalizeWorkspace } from "./normalizer.mjs";

const MAX_INPUT_BYTES = 128 * 1024 * 1024;
const rootFields = ["version", "offset_unit", "sources", "objects"];
const lists = {
  operators: "operatorAssignments", contacts: "operatorContacts",
  geography: "geographies", services: "serviceCategories", financing: "financingRules",
  files: "fileSources", documents: "documentRequirements",
};
const requirements = {
  "Obowiązkowy": "REQUIRED", "Warunkowy": "CONDITIONAL", "Informacyjny": "INFORMATIONAL",
};
const signatures = {
  "Nie jest wymagany": "NOT_REQUIRED", "Wymagany podpisany plik": "REQUIRED_FILE",
  "Dowód w systemie operatora": "EXTERNAL_OPERATOR",
};
const documentFields = ["client_requirement", "signature_requirement", "intended_use",
  "condition", "delivery_stage", "responsibility", "required_evidence"];
const isRecord = (x) => !!x && typeof x === "object" && !Array.isArray(x);
const keyOf = (x) => typeof x === "string" && x.trim() ? x : null;
const known = (obj, key) => Object.hasOwn(obj, key) ? obj[key] : undefined;
const scoped = (owner, key) => JSON.stringify([owner, key]);

export function isPortableV1(value) {
  return isRecord(value) && value.version === 1 && value.offset_unit === "unicode_codepoint"
    && Array.isArray(value.sources) && Array.isArray(value.objects);
}

async function parseFile(path) {
  try {
    const file = await stat(path);
    if (!file.isFile() || file.size > MAX_INPUT_BYTES) throw new Error();
    const bytes = await readFile(path);
    return { document: JSON.parse(bytes.toString("utf8")),
      fingerprint: createHash("sha256").update(bytes).digest("hex") };
  } catch {
    throw new Error("Cannot read the input as a JSON file of at most 128 MiB.");
  }
}

export async function readPortableInput(path, directory) {
  if (path) {
    const result = await parseFile(path);
    if (!isPortableV1(result.document)) {
      throw new Error("Expected Burbot Portable JSON v1 with offset_unit unicode_codepoint.");
    }
    return { ...result, path };
  }
  const matches = [];
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".json")) continue;
    const candidate = join(directory, entry.name);
    const result = await parseFile(candidate).catch(() => null);
    if (result && isPortableV1(result.document)) matches.push({ ...result, path: candidate });
    if (matches.length === 2) throw new Error("Several Portable JSON files are present. Select one with --input.");
  }
  if (!matches.length) throw new Error("Place a Burbot Portable JSON v1 export in the input directory or set --input.");
  return matches[0];
}

function indexRows(list) {
  const index = new Map();
  for (const row of list) {
    const key = keyOf(row?.key);
    if (key) index.set(key, index.has(key) ? null : row);
  }
  return index;
}

function downloadName(row, source) {
  if (keyOf(row.name)) return row.name;
  if (keyOf(source?.filename)) return source.filename;
  try {
    const name = decodeURIComponent(basename(new URL(source.url).pathname));
    if (/\.[a-z0-9]{2,6}$/iu.test(name)) return name;
  } catch {
    // Metadata can declare the filename when the download endpoint has no suffix.
  }
  return keyOf(row.metadata?.display_name);
}

export function normalizePortable(document, { fingerprint = null, file = null } = {}) {
  if (!isPortableV1(document)) throw new Error("Invalid Burbot Portable JSON v1.");
  const objects = indexRows(document.objects);
  const sources = indexRows(document.sources);
  const services = new Map([...objects].map(([key, object]) =>
    [key, indexRows(Array.isArray(object?.services) ? object.services : [])]));
  const state = { objects: [], ...Object.fromEntries(Object.values(lists).map((collection) =>
    [collection, []])) };
  const issues = [];
  const retainedFields = [];

  function retained(record, fields, ctx) {
    for (const field of Object.keys(record ?? {})) {
      if (!fields.includes(field)) retainedFields.push({ ...ctx, field, code: "UNSUPPORTED_SOURCE_FIELD" });
    }
  }

  function block(ctx, code, message, details = {}) {
    issues.push({ ...ctx, code, ...details, message });
  }

  function objectRef(ref, type, ctx, field) {
    const key = isRecord(ref) && Object.keys(ref).length === 1 ? keyOf(ref.$ref) : null;
    const target = objects.get(key);
    if (!target || target.type !== type) {
      block(ctx, "MISSING_REFERENCE", "Include the uniquely referenced object of the expected type.", {
        field, targetId: key, targetType: type,
      });
    }
    return key;
  }

  function sourceRef(value, ctx, field) {
    const key = keyOf(value);
    const source = sources.get(key);
    if (!source) block(ctx, "MISSING_REFERENCE", "Include the uniquely referenced source.", {
      field, targetId: key, targetType: "SOURCE",
    });
    return source;
  }

  function evidence(record, ctx) {
    for (const [field, citations] of Object.entries(record.evidence ?? {})) {
      if (!Array.isArray(citations)) {
        block(ctx, "INVALID_EVIDENCE", "Evidence must be a list of citations.", { field });
        continue;
      }
      for (const citation of citations) sourceRef(citation?.source, ctx, "evidence." + field);
    }
    for (const [field, references] of Object.entries(record.source_references ?? {})) {
      if (!Array.isArray(references)) {
        block(ctx, "INVALID_EVIDENCE", "Source references must be a list.", { field });
        continue;
      }
      for (const ref of references) {
        if (ref?.source != null) sourceRef(ref.source, ctx, "source_references." + field);
      }
    }
  }

  function rows(object, property, cb) {
    if (object[property] == null) return;
    if (!Array.isArray(object[property])) {
      block({ collection: "objects", sourceObjectId: object.key, field: property },
        "INVALID_SOURCE_ROW", "Expected a list in the Portable export.");
      return;
    }
    const collection = lists[property];
    const counts = new Map();
    const rowKey = (row) => keyOf(row?.key) ??
      (property === "files" ? keyOf(row?.source) :
        property === "documents" ? keyOf(row?.document_type_key) : null);
    // Older v1 attachment exports identified file rows by source key.
    for (const row of object[property]) {
      const key = rowKey(row);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    for (const row of object[property]) {
      const key = rowKey(row);
      if (!isRecord(row) || !key) {
        block({ collection: "objects", sourceObjectId: object.key, field: property },
          "INVALID_SOURCE_ROW", "A row needs a stable Portable key.");
        continue;
      }
      const id = scoped(object.key, key);
      const ctx = { collection, sourceObjectId: object.key, sourceRowKey: id };
      if (counts.get(key) > 1) {
        block(ctx, "DUPLICATE_SOURCE_ID", "Several rows in this collection use the same Portable key.");
        // The normalizer retains a representative, which remains blocked.
      }
      const result = cb(row, ctx, { id, importKey: key, objectId: object.key });
      if (result) state[collection].push(result);
    }
  }

  retained(document, rootFields, { collection: "input" });
  for (const [index, source] of document.sources.entries()) {
    if (!sources.get(keyOf(source?.key))) block({ collection: "sources", sourceIndex: index },
      "INVALID_SOURCE_IDENTITY", "A source key is missing or occurs more than once.");
  }

  for (const object of document.objects) {
    const owner = keyOf(object?.key);
    const ctx = { collection: "objects", sourceObjectId: owner };
    if (!owner || !isRecord(object.data)) {
      block(ctx, "INVALID_SOURCE_ROW", "An object needs a stable key and a data object.");
      continue;
    }
    const values = { ...object.data };
    retained(object, ["key", "type", "data", "source_url", "evidence", "source_references",
      ...Object.keys(lists)], ctx);
    evidence(object, ctx);
    if (values.project_id != null) {
      values.project_id = objectRef(values.project_id, "project", ctx, "project_id");
    }
    if (values.operator_id != null) {
      values.operator_id = objectRef(values.operator_id, "operator", ctx, "operator_id");
    }
    state.objects.push({
      id: owner, importKey: owner, type: object.type, values, sourceUrl: object.source_url,
    });
    const nested = ["key", "evidence", "source_references"];
    rows(object, "operators", (row, ctx, identity) => {
      retained(row, [...nested, "operator", "operator_type"], ctx);
      evidence(row, ctx);
      return { ...identity, operatorId: objectRef(row.operator, "operator", ctx, "operator"),
        operatorType: row.operator_type };
    });
    const contactOrder = new Map();
    rows(object, "contacts", (row, ctx, identity) => {
      retained(row, [...nested, "kind", "value"], ctx);
      evidence(row, ctx);
      const variant = (contactOrder.get(row.kind) ?? 0) + 1;
      contactOrder.set(row.kind, variant);
      return { ...identity, kind: row.kind, value: row.value, variant_no: variant };
    });
    rows(object, "services", (row, ctx, identity) => {
      retained(row, [...nested, "label"], ctx);
      evidence(row, ctx);
      return { ...identity, label: row.label };
    });
    rows(object, "geography", (row, ctx, identity) => {
      retained(row, [...nested, "type", "role", "name", "value", "terytCode", "nutsCode", "operator"], ctx);
      evidence(row, ctx);
      return { ...row, ...identity, operatorId: row.operator == null ? null :
        objectRef(row.operator, "operator", ctx, "operator") };
    });
    rows(object, "financing", (row, ctx, identity) => {
      retained(row, [...nested, "service", "company_size", "data"], ctx);
      evidence(row, ctx);
      if (!isRecord(row.data)) block(ctx, "INVALID_SOURCE_ROW", "Financing needs a data object.");
      const projectId = object.type === "project" ? owner : values.project_id;
      const service = keyOf(row.service);
      if (row.service != null && (!service || !services.get(projectId)?.get(service))) {
        block(ctx, "MISSING_REFERENCE", "Include this service category on the referenced project.", {
          field: "service", targetId: service, targetType: "SERVICE_CATEGORY",
        });
      }
      return { ...row.data, ...identity, company_size: row.company_size,
        service_category_id: service ? scoped(projectId, service) : null };
    });

    // A native row can describe one upload and its logical requirement.
    const nativeFiles = new Map();
    rows(object, "files", (row, ctx, identity) => {
      retained(row, [...nested, "source", "source_page", "without_template", "metadata", "name",
        "source_files"], ctx);
      evidence(row, ctx);
      const metadata = isRecord(row.metadata) ? row.metadata : {};
      if (row.metadata != null && !isRecord(row.metadata)) {
        block(ctx, "INVALID_FILE_METADATA", "File metadata must be a JSON object.");
      }
      if (row.without_template != null && typeof row.without_template !== "boolean") {
        block(ctx, "INVALID_FILE_MODE", "without_template must be a boolean.");
      }
      const logicalOnly = row.without_template === true;
      if (logicalOnly && row.source != null) {
        block(ctx, "DOCUMENT_TEMPLATE_CONTRADICTION", "A no-template requirement must omit the physical source.");
      }
      const source = logicalOnly ? undefined : sourceRef(row.source, ctx, "source");
      const sourcePage = row.source_page == null ? undefined : sourceRef(row.source_page, ctx, "source_page");
      const describesRequirement = logicalOnly || documentFields.some((field) => metadata[field] != null);
      if (describesRequirement) {
        const documentCtx = { ...ctx, collection: "documentRequirements" };
        if (logicalOnly) {
          issues.push(...issues.filter((issue) =>
            issue.collection === ctx.collection && issue.sourceRowKey === ctx.sourceRowKey)
            .map((issue) => ({ ...issue, collection: documentCtx.collection })));
        }
        state.documentRequirements.push({
          ...metadata, ...identity, label: metadata.display_name ?? row.name,
          purpose: metadata.intended_use,
          requirement: known(requirements, metadata.client_requirement) ?? metadata.client_requirement,
          signature_requirement: known(signatures, metadata.signature_requirement) ?? metadata.signature_requirement,
          fulfillment_mode: logicalOnly ? "WITHOUT_OPERATOR_TEMPLATE" : "OPERATOR_TEMPLATE",
          original_file_source_id: logicalOnly ? null : identity.id,
          source_file_source_ids: fileRefs(row.source_files, owner, documentCtx),
          source_url: metadata.source_url ?? sourcePage?.url,
          portableMetadata: metadata,
        });
      }
      if (logicalOnly) return null;
      nativeFiles.set(identity.importKey, { id: identity.id, describesRequirement });
      return {
        ...metadata, ...identity, url: source?.url, name: downloadName(row, source),
        fileType: source?.type, sourcePageUrl: sourcePage?.url, sourceKey: source?.key,
        sha256: source?.sha256, sizeBytes: source?.size_bytes, portableMetadata: metadata,
      };
    });

    function fileRefs(refs, objectId, ctx) {
      if (refs == null) return [];
      if (Array.isArray(refs) && refs.every(keyOf)) return refs.map((key) => scoped(objectId, key));
      block(ctx, "INVALID_DOCUMENT_FILE_REFERENCES", "File references must be Portable row keys.");
      return [];
    }

    rows(object, "documents", (row, ctx, identity) => {
      retained(row, [...nested, "data", "document_type_key", "original_file", "source_files"], ctx);
      evidence(row, ctx);
      if (!isRecord(row.data)) block(ctx, "INVALID_SOURCE_ROW", "A requirement needs a data object.");
      const original = row.original_file ? scoped(owner, row.original_file) : null;
      if (nativeFiles.get(row.original_file)?.describesRequirement) {
        const physical = { collection: "documentRequirements", sourceObjectId: owner, sourceRowKey: original };
        for (const conflict of [ctx, physical]) {
          block(conflict, "DUPLICATE_DOCUMENT_REPRESENTATION",
            "The same requirement appears in the unified file row and the legacy documents list.");
        }
      }
      return { ...row.data, ...identity, document_type_key: row.document_type_key,
        original_file_source_id: original, source_file_source_ids: fileRefs(row.source_files, owner, ctx) };
    });
  }

  const model = normalizeWorkspace(state, {
    format: "portable", version: 1, file: file ? basename(file) : null, fingerprint,
  }, issues);
  return { ...model, provenance: document, retainedFields };
}
