// Ollama-compatible model list (GET /api/tags) built from 9router's own model
// list, so an Ollama client sees every model, combo and custom model the
// gateway routes. Only fields 9router really knows are emitted, plus digest:
// the official CLI prints digest[:12] for every model ("ollama list" panics on an
// empty one), so each entry carries the SHA-256 of its model id. It identifies the
// name, not model weights. Size has no honest value and is omitted; details
// carries the family (see ollamaModelInfo.js).

import { createHash } from "node:crypto";

import { toOllamaDetails } from "./ollamaModelInfo.js";

const OLLAMA_UNKNOWN_TIME = new Date(0).toISOString();

function toModifiedAt(createdSeconds) {
  if (!Number.isFinite(createdSeconds)) return OLLAMA_UNKNOWN_TIME;
  const modified = new Date(createdSeconds * 1000);
  // A finite but out-of-range value must not fail the whole listing.
  return Number.isNaN(modified.getTime()) ? OLLAMA_UNKNOWN_TIME : modified.toISOString();
}

// Deterministic stand-in digest: SHA-256 hex of the model id (64 characters).
function digestOfModelId(id) {
  return createHash("sha256").update(id).digest("hex");
}

// models: entries of the /v1/models list ({ id, created? }). created is epoch
// seconds; buildModelsList emits none today, so modified_at is the epoch for
// real data until a producer adds it. Entries without a
// string id are skipped; duplicate ids are listed once. Each entry also carries
// the details block (family; the other fields are empty), see ollamaModelInfo.js.
export function toOllamaTags(models) {
  const seen = new Set();
  const entries = [];
  for (const model of Array.isArray(models) ? models : []) {
    if (typeof model?.id !== "string" || !model.id || seen.has(model.id)) continue;
    seen.add(model.id);
    entries.push({
      name: model.id,
      model: model.id,
      modified_at: toModifiedAt(model.created),
      digest: digestOfModelId(model.id),
      details: toOllamaDetails(model),
    });
  }
  return { models: entries };
}
