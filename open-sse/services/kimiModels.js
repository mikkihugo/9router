// Kimi Code live model discovery.
//
// GET https://api.kimi.com/coding/v1/models returns the catalog of the Kimi
// Code account behind the credential: an OpenAI-style list whose rows carry the
// context window, the input modalities and the thinking efforts of each model.
//
// Recorded 2026-12-19 from api.kimi.com/coding/v1/models (metadata only, no
// credentials):
//
//   {
//     "object": "list",
//     "has_more": false,
//     "data": [
//       {
//         "id": "kimi-for-coding",
//         "display_name": "K2.8 Preview",
//         "context_length": 1048576,
//         "supports_reasoning": true,
//         "supports_image_in": true,
//         "supports_video_in": true,
//         "supports_dynamic_tools": true,
//         "supports_thinking_type": "only",
//         "think_efforts": {
//           "support": true,
//           "valid_efforts": ["low", "high", "max"],
//           "default_effort": "max"
//         },
//         "modalities": { "input": ["text", "image", "video"], "output": ["text"] },
//         "limit": { "context": 1048576 }
//       },
//       { "id": "kimi-for-coding-highspeed", "context_length": 262144, ... },
//       { "id": "k3.1-pro-highspeed", "context_length": 1048576 },
//       { "id": "k3", "context_length": 1048576 },
//       { "id": "k3-256k", "context_length": 262144 },
//       { "id": "k3.1-pro", "context_length": 1048576 }
//     ]
//   }
//
// The curated registry entries stay the offline fallback; GET /v1/models and
// the dashboard provider page resolve this catalog live.
//
// Mirrors xaiModels.js: a pure parse step plus a resolve step that answers
// with warnings instead of throwing, so callers fall back to the static
// catalog. A successful listing is cached per credential.

import { createHash } from "node:crypto";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { buildKimiHeaders } from "../config/appConstants.js";
import { isKimiPlatformApiKey } from "./kimi.js";

export const KIMI_MODELS_URL = "https://api.kimi.com/coding/v1/models";

// The whole discovery is bounded: a stalled Kimi or proxy answer must not delay
// the listings. The deadline covers the request, the body read and the parse.
export const KIMI_DISCOVERY_TIMEOUT_MS = 8 * 1000;

const CACHE_TTL_MS = 5 * 60 * 1000;

// One entry per credential. The cap keeps a busy gateway from growing the
// cache without bound.
export const MAX_CACHED_ACCOUNTS = 32;

const catalogCache = new Map();

// A failed discovery is remembered briefly so a down Kimi does not make every
// listing wait out the full deadline, and concurrent listings share one request.
export const FAILURE_COOLDOWN_MS = 30 * 1000;
const failureCache = new Map();
const inFlightDiscoveries = new Map();

// Hashed so the credential is not held as a map key.
const cacheKey = (token) => createHash("sha256").update(`kimi:${token}`).digest("hex");

export function clearKimiModelCache() {
  catalogCache.clear();
  failureCache.clear();
  inFlightDiscoveries.clear();
}

export const kimiModelCacheSize = () => catalogCache.size;

// Expired entries go on every resolution, not only after a successful fetch:
// a cache miss, a failed fetch or an abandoned credential must not leave one
// behind.
function pruneExpiredCatalogs(now = Date.now()) {
  for (const [key, entry] of catalogCache) {
    if (entry.expiresAt <= now) catalogCache.delete(key);
  }
  for (const [key, entry] of failureCache) {
    if (entry.until <= now) failureCache.delete(key);
  }
}

function rememberCatalog(token, models) {
  const now = Date.now();
  pruneExpiredCatalogs(now);
  catalogCache.set(cacheKey(token), { expiresAt: now + CACHE_TTL_MS, models });
  // The oldest entry leaves when the cap is reached.
  while (catalogCache.size > MAX_CACHED_ACCOUNTS) {
    const oldest = catalogCache.keys().next().value;
    catalogCache.delete(oldest);
  }
}

// Error messages can quote response bodies, addresses or proxy credentials, so
// only the category is reported.
function describeFailure(error) {
  if (error instanceof SyntaxError) return "invalid JSON in response";
  if (error?.name === "AbortError" || error?.name === "TimeoutError") return "timed out";
  return "request failed";
}

class KimiDiscoveryTimeoutError extends Error {
  constructor() {
    super("Kimi model discovery timed out");
    this.name = "TimeoutError";
  }
}

// Bounds the whole discovery - request, body read and parse. The signal aborts
// the pending request so the socket does not linger after the deadline.
async function withDiscoveryTimeout(run, timeoutMs, callerSignal) {
  const controller = new AbortController();
  const abortFromCaller = () => controller.abort();
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener("abort", abortFromCaller, { once: true });
  }
  let timer = null;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new KimiDiscoveryTimeoutError());
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
  });
  const work = run(controller.signal);
  // The abort rejects the pending request; the race already settled, so the
  // rejection is absorbed here instead of surfacing as an unhandled one.
  work.catch(() => {});
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener?.("abort", abortFromCaller);
  }
}

// The context window is a token count: only a positive integer is one. The
// upstream publishes a number, so a quoted or fractional value is malformed and
// must not become a window.
function toContextWindow(value) {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

// An upstream flag is published only when the upstream states it: an absent
// flag must not turn into an authoritative false.
function toFlag(value) {
  return typeof value === "boolean" ? value : null;
}

function modalitiesInclude(item, modality) {
  const input = item?.modalities?.input;
  return Array.isArray(input) && input.includes(modality);
}

// The model takes an image when the upstream says so or when the input
// modalities list one.
function toVision(item) {
  const supportsImage = toFlag(item.supports_image_in);
  const imageModality = modalitiesInclude(item, "image");
  if (supportsImage === true || imageModality) return true;
  if (supportsImage === false) return false;
  return null;
}

// The thinking efforts the upstream serves. The catalog publishes them under
// think_efforts; the shape matches the one route.js reads from a live row.
function toThinking(item) {
  const efforts = item?.think_efforts;
  if (!efforts || efforts.support !== true) return null;
  const values = Array.isArray(efforts.valid_efforts)
    ? [...new Set(efforts.valid_efforts.filter((effort) => typeof effort === "string" && effort.trim()))]
    : [];
  if (!values.length) return null;
  const thinking = { values };
  if (typeof efforts.default_effort === "string" && efforts.default_effort.trim()) {
    thinking.default = efforts.default_effort.trim();
  }
  return thinking;
}

function toDisplayName(item, id) {
  return typeof item.display_name === "string" && item.display_name.trim() ? item.display_name.trim() : id;
}

/**
 * Map the live catalog onto registry-shaped rows.
 *
 * The rows carry only what the upstream states: a context window is published
 * when the upstream published a positive integer, and a capability flag is
 * published when the upstream stated it.
 */
export function parseKimiModels(data) {
  const entries = Array.isArray(data) ? data : data?.data ?? data?.models ?? [];
  if (!Array.isArray(entries)) return [];

  const seen = new Set();
  const models = [];

  for (const item of entries) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const capabilities = {};
    const contextWindow = toContextWindow(item.context_length)
      ?? toContextWindow(item.limit?.context)
      ?? toContextWindow(item.context_window)
      ?? toContextWindow(item.max_context_length);
    if (contextWindow !== null) capabilities.contextWindow = contextWindow;

    const vision = toVision(item);
    if (vision !== null) capabilities.vision = vision;
    const videoInput = toFlag(item.supports_video_in);
    if (videoInput !== null) capabilities.videoInput = videoInput;
    const reasoning = toFlag(item.supports_reasoning);
    if (reasoning !== null) capabilities.reasoning = reasoning;

    const model = { id, name: toDisplayName(item, id), capabilities };
    const thinking = toThinking(item);
    if (thinking) model.thinking = thinking;
    models.push(model);
  }

  return models;
}

// The static table knows the modalities and the thinking format of a model; the
// live catalog knows its context window. Merging keeps both: the listing
// publishes one capability set and the live window wins.
function toPublishedModel(model) {
  const capabilities = { ...getCapabilitiesForModel("kimi", model.id), ...model.capabilities };
  return {
    id: model.id,
    name: model.name,
    contextLength: capabilities.contextWindow,
    capabilities,
    ...(model.thinking ? { thinking: model.thinking } : {}),
  };
}

/**
 * Merge the live catalog with the curated entries.
 *
 * The live rows own the metadata of the models they serve. A curated id the
 * live catalog does not list stays listed: the provider also serves the
 * platform lineup, which the Code catalog does not describe.
 */
export function mergeCuratedKimiModels(liveModels, curatedModels) {
  const merged = [];
  const seen = new Set();
  for (const live of liveModels || []) {
    if (!live?.id || seen.has(live.id)) continue;
    seen.add(live.id);
    merged.push(live);
  }
  for (const curated of curatedModels || []) {
    if (!curated?.id || seen.has(curated.id)) continue;
    seen.add(curated.id);
    merged.push(curated);
  }
  return merged;
}

/**
 * Resolve the live catalog of one Kimi connection.
 *
 * Never throws: a failure is a warning, so the caller falls back to the static
 * catalog.
 *
 * Auth mirrors the registry: the credential is the api key or the OAuth access
 * token (the registry's combined auth), sent as a Bearer token next to the
 * X-Msh-* client headers the Kimi transports always carry. Moonshot platform
 * keys are skipped - they are served by api.moonshot.ai, whose catalog is a
 * different one.
 */
export async function resolveKimiModels(credentials, options = {}) {
  const {
    fetchFn = proxyAwareFetch,
    log = console,
    proxyOptions = null,
    signal,
    forceRefresh = false,
    timeoutMs = KIMI_DISCOVERY_TIMEOUT_MS,
  } = options;

  // Every resolution prunes the expired entries, not only a successful one.
  pruneExpiredCatalogs();

  const apiKey = typeof credentials?.apiKey === "string" && credentials.apiKey ? credentials.apiKey : null;
  const accessToken = typeof credentials?.accessToken === "string" && credentials.accessToken ? credentials.accessToken : null;

  // A platform key belongs to api.moonshot.ai, whose catalog this resolver
  // does not describe. The curated entries stay the answer for it.
  if (apiKey && isKimiPlatformApiKey(apiKey)) {
    return { models: [], warning: "Kimi platform API keys are served by Moonshot, not by the Kimi Code catalog." };
  }

  // The registry authenticates both credential kinds with the same header.
  const token = apiKey || accessToken;
  if (!token) return { models: [], warning: "Kimi access token or API key is missing." };

  const cached = forceRefresh ? null : catalogCache.get(cacheKey(token));
  if (cached && cached.expiresAt > Date.now()) return { models: cached.models };

  const key = cacheKey(token);
  const failed = forceRefresh ? null : failureCache.get(key);
  if (failed && failed.until > Date.now()) return { models: [], warning: failed.warning };
  const shared = inFlightDiscoveries.get(key);
  if (shared) return shared;

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    ...buildKimiHeaders(credentials?.providerSpecificData?.deviceId),
  };

  const discovery = (async () => { try {
    const result = await withDiscoveryTimeout(async (requestSignal) => {
      const response = await fetchFn(
        KIMI_MODELS_URL,
        {
          method: "GET",
          headers,
          signal: requestSignal,
        },
        proxyOptions,
      );

      if (!response.ok) {
        // The status only: an upstream error body may name the account.
        return { models: [], warning: `Kimi model discovery failed (${response.status})` };
      }

      const parsed = parseKimiModels(await response.json());
      if (!parsed.length) return { models: [], warning: "Kimi returned no selectable models." };
      return { models: parsed.map(toPublishedModel) };
    }, timeoutMs, signal);

    if (result.models.length) rememberCatalog(token, result.models);
    return result;
  } catch (error) {
    log?.warn?.("Kimi model discovery failed", { errorName: error?.name });
    return { models: [], warning: `Kimi model discovery failed: ${describeFailure(error)}` };
  } })().then((result) => {
    if (result.models.length) failureCache.delete(key);
    else failureCache.set(key, { until: Date.now() + FAILURE_COOLDOWN_MS, warning: result.warning });
    return result;
  }).finally(() => inFlightDiscoveries.delete(key));
  inFlightDiscoveries.set(key, discovery);
  return discovery;
}
