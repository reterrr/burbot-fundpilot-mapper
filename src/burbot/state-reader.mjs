import { readFile } from "node:fs/promises";

export const DEFAULT_STATE_URL = "http://127.0.0.1:8765/state";

const optionalCollections = [
  "operatorAssignments",
  "operatorContacts",
  "geographies",
  "financingRules",
  "serviceCategories",
  "fileSources",
  "documentRequirements",
  "importSources",
  "importTargetEvidence",
  "fieldEvidence",
];

export function validateBurbotState(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    throw new Error("Burbot state must be a JSON object.");
  }
  if (state.version !== 1) {
    throw new Error("Unsupported Burbot state version. Expected version 1.");
  }
  if (!Number.isSafeInteger(state.revision) || state.revision < 0) {
    throw new Error("Burbot state revision must be a nonnegative safe integer.");
  }
  for (const key of ["objects", "rules"]) {
    if (!Array.isArray(state[key])) {
      throw new Error(`Burbot state ${key} must be an array.`);
    }
  }

  const validated = { ...state };
  for (const key of optionalCollections) {
    if (state[key] !== undefined && !Array.isArray(state[key])) {
      throw new Error(`Burbot state ${key} must be an array when present.`);
    }
    validated[key] = state[key] ?? [];
  }
  return validated;
}

export async function readBurbotState({
  stateUrl = process.env.BURBOT_STATE_URL || DEFAULT_STATE_URL,
  stateFile,
} = {}) {
  let body;
  if (stateFile !== undefined) {
    try {
      body = await readFile(stateFile, "utf8");
    } catch {
      throw new Error("Could not read the Burbot snapshot file.");
    }
  } else {
    let url;
    try {
      url = new URL(stateUrl);
    } catch {
      throw new Error("Burbot state URL must be an absolute HTTP(S) URL.");
    }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw new Error("Burbot state URL must use HTTP(S) without embedded credentials.");
    }

    let response;
    try {
      response = await fetch(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new Error(
        "Could not connect to the Burbot state endpoint. Check that the local service is running.",
      );
    }
    if (response.status === 204) {
      return validateBurbotState({ version: 1, revision: 0, objects: [], rules: [] });
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Burbot state request returned HTTP ${response.status}.`);
    }
    try {
      body = await response.text();
    } catch {
      throw new Error("Could not read the Burbot state response.");
    }
  }

  let state;
  try {
    state = JSON.parse(body);
  } catch {
    throw new Error("Burbot state is invalid JSON.");
  }
  return validateBurbotState(state);
}
