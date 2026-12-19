// Muse (Meta Model API) live model discovery.
//
// GET https://api.meta.ai/v1/models returns {data:[{id, object, created,
// owned_by}]}: no type, modality or capability field, so the chat lineup is
// recognised by id family. Everything else the endpoint lists (image, video,
// voice and assetgen models, sam) runs on endpoints the muse registry entry
// does not declare, so it is not listed, as parseXaiModels does for the xAI
// voice models. The registry keeps the wire format: muse-spark ids pin
// Responses through the family rule in providers/models/helpers.js, so a live
// entry carries no targetFormat.
//
// Muse has no credential refresh path, so a 401 or 403 is reported as a
// warning and callers fall back to the static catalog. A successful listing is
// cached per credential, as for the xAI catalog.

import { createHash } from "node:crypto";
import { deriveModelName } from "../providers/models/namePatterns.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";

export const MUSE_MODELS_URL = "https://api.meta.ai/v1/models";
export const MUSE_API_VERSION = "1.0.0";
// Bounds the request and the body read: a stalled Meta or proxy answer must not
// delay the listings.
export const MUSE_DISCOVERY_TIMEOUT_MS = 8 * 1000;
const CACHE_TTL_MS = 5 * 60 * 1000;
// A failed listing is remembered this long, so a refused or stalled Muse login
// costs one bounded call per minute instead of one per /v1/models request
// (the same rule as keyedOpenAiModels.js).
export const FAILURE_COOLDOWN_MS = 60 * 1000;
// One entry per credential; the cap keeps a busy gateway from growing the cache.
export const MAX_CACHED_ACCOUNTS = 32;

const MUSE_CHAT_MODEL_PATTERN = /^muse-(?:spark|ember|wonder)(?:$|[-_.\d])/i;

const catalogCache = new Map();

// Hashed so the credential is not held as a map key.
const cacheKey = (token) => createHash("sha256").update(`muse:${token}`).digest("hex");

export function clearMuseModelCache() {
  catalogCache.clear();
}

function pruneExpiredCatalogs(now = Date.now()) {
  for (const [key, entry] of catalogCache) {
    if (entry.expiresAt <= now) catalogCache.delete(key);
  }
}

function rememberCatalog(token, entry, ttlMs) {
  const now = Date.now();
  pruneExpiredCatalogs(now);
  // Delete first so an updated entry moves to the end of the eviction order.
  catalogCache.delete(cacheKey(token));
  catalogCache.set(cacheKey(token), { ...entry, expiresAt: now + ttlMs });
  while (catalogCache.size > MAX_CACHED_ACCOUNTS) {
    catalogCache.delete(catalogCache.keys().next().value);
  }
}

// Error messages can quote response bodies, addresses or proxy credentials, so
// only the category is reported.
function describeFailure(error) {
  if (error instanceof SyntaxError) return "invalid JSON in response";
  if (error?.name === "AbortError" || error?.name === "TimeoutError") return "timed out";
  return "request failed";
}

/**
 * Map the live catalog onto registry-shaped chat entries.
 */
export function parseMuseModels(data) {
  const entries = Array.isArray(data) ? data : data?.data ?? data?.models ?? [];
  if (!Array.isArray(entries)) return [];
  const seen = new Set();
  const models = [];
  for (const item of entries) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id || seen.has(id) || !MUSE_CHAT_MODEL_PATTERN.test(id)) continue;
    seen.add(id);
    models.push({ id, name: deriveModelName(id) });
  }
  return models;
}

export async function resolveMuseModels(credentials, options = {}) {
  const {
    fetchFn = proxyAwareFetch,
    proxyOptions = null,
    signal,
    forceRefresh = false,
    timeoutMs = MUSE_DISCOVERY_TIMEOUT_MS,
  } = options;

  pruneExpiredCatalogs();

  const token = credentials?.accessToken || credentials?.apiKey;
  if (!token) return { models: [], warning: "Muse access token or API key is missing." };

  const cached = forceRefresh ? null : catalogCache.get(cacheKey(token));
  if (cached && cached.expiresAt > Date.now()) {
    return cached.warning ? { models: [], warning: cached.warning } : { models: cached.models };
  }
  const fail = (warning) => {
    rememberCatalog(token, { models: [], warning }, FAILURE_COOLDOWN_MS);
    return { models: [], warning };
  };

  // Same rule as the museHeaders hook of the chat executor: the version header
  // goes with OAuth tokens only.
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  if (credentials?.accessToken && !credentials?.apiKey) headers["x-api-version"] = MUSE_API_VERSION;

  const deadline = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetchFn(
      MUSE_MODELS_URL,
      { method: "GET", headers, signal: signal ? AbortSignal.any([signal, deadline]) : deadline },
      proxyOptions,
    );
    // The status only: an upstream error body may name the account.
    if (!response.ok) return fail(`Muse model discovery failed (${response.status})`);
    const parsed = parseMuseModels(await response.json());
    if (!parsed.length) return fail("Muse returned no chat models.");
    const models = parsed.map((model) => ({ ...model, capabilities: { ...getCapabilitiesForModel("muse", model.id) } }));
    rememberCatalog(token, { models }, CACHE_TTL_MS);
    return { models };
  } catch (error) {
    // A caller's own abort is not Muse's failure: do not cool down for it.
    const warning = `Muse model discovery failed: ${describeFailure(error)}`;
    return signal?.aborted ? { models: [], warning } : fail(warning);
  }
}
