// ChatGPT plan live model roster.
//
// GET https://api.openai.com/v1/models with the plan bearer token returns the
// signed-in account's own roster: {"models":[{"slug","display_name",
// "visibility"}]}. OpenAI documents that only the rows with visibility "list"
// are meant for a picker, so the parse keeps those and drops the rest; a
// hidden row would be advertised to clients and fail at request time.
//
// The curated registry entries stay the offline fallback: the live roster
// replaces them in the published catalog whenever the connection holds a usable
// plan token, and the curated list answers when the roster cannot be read.
//
// A roster belongs to one account, so the cache is keyed by the credential and
// one account never sees another account's rows.
//
// SHAPE: the endpoint and the roster shape (models[] with slug, display_name
// and visibility) are documented by OpenAI for Sign in with ChatGPT. The
// optional per-row context window is NOT part of that published contract, so it
// is read best-effort and the curated capability table answers when a row
// states none. doubt>=2.

import { createHash } from "node:crypto";
import { deriveModelName } from "../providers/models/namePatterns.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { CHATGPT_MODELS_URL } from "../config/chatgpt.js";

export { CHATGPT_MODELS_URL };

// Bounds the request and the body read: a stalled OpenAI or proxy answer must
// not delay the listings.
export const CHATGPT_DISCOVERY_TIMEOUT_MS = 8 * 1000;

const CACHE_TTL_MS = 5 * 60 * 1000;

// One entry per credential. The cap keeps a busy gateway from growing the
// cache without bound.
export const MAX_CACHED_ACCOUNTS = 32;

const catalogCache = new Map();

// A failed discovery is remembered briefly so a down upstream does not make
// every listing wait out the full deadline, and concurrent listings share one
// request.
export const FAILURE_COOLDOWN_MS = 30 * 1000;
const failureCache = new Map();
const inFlightDiscoveries = new Map();

// Hashed so the credential is not held as a map key.
const cacheKey = (token) => createHash("sha256").update(`chatgpt:${token}`).digest("hex");

export function clearChatgptModelCache() {
  catalogCache.clear();
  failureCache.clear();
  inFlightDiscoveries.clear();
}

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

// A published id is sent back to the upstream on the next request, so it must
// look like a model id and not carry spaces or control characters.
const VALID_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/~-]{0,255}$/;

// The plan route serves the Responses API only. A roster row from a media or
// audio family runs on an endpoint this provider does not declare, so it is not
// published as a chat model.
const NON_CHAT_FAMILIES = new Set([
  "3d", "asr", "audio", "embedding", "embeddings", "image", "moderation",
  "music", "realtime", "rerank", "reranker", "speech", "stt", "transcription",
  "tts", "video", "whisper",
]);

function isChatModelId(id) {
  return !id.split(/[-._]/).some((token) => NON_CHAT_FAMILIES.has(token.toLowerCase()));
}

// A context window is a token count: a fractional value is malformed, and a
// value outside the plausible range is not a window.
function toContextLength(value) {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  if (value <= 0 || value > 16_000_000) return null;
  return value;
}

/**
 * Map the live roster onto registry-shaped entries.
 *
 * Only the rows the account may pick are published: a hidden row would be
 * advertised to clients and fail at request time.
 */
export function parseChatgptModels(data) {
  const rows = Array.isArray(data?.models) ? data.models : [];
  if (!Array.isArray(rows)) return [];
  const seen = new Set();
  const models = [];
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    if (row.visibility !== "list") continue;
    const id = typeof row.slug === "string" ? row.slug.trim() : "";
    if (!VALID_MODEL_ID.test(id) || seen.has(id)) continue;
    if (!isChatModelId(id)) continue;
    seen.add(id);
    const label = typeof row.display_name === "string" ? row.display_name.trim() : "";
    const model = { id, name: label || deriveModelName(id) };
    const contextLength = toContextLength(row.context_window);
    if (contextLength !== null) model.contextLength = contextLength;
    models.push(model);
  }
  return models;
}

// The curated table knows the model's capabilities; the live roster knows the
// window the account actually gets. Merging keeps both: one capability set is
// published and the live window wins.
function withLiveCapabilities(model) {
  const caps = getCapabilitiesForModel("chatgpt", model.id);
  if (!Number.isFinite(model.contextLength)) return { ...caps };
  return { ...caps, contextWindow: model.contextLength };
}

export async function resolveChatgptModels(credentials, options = {}) {
  const {
    fetchFn = proxyAwareFetch,
    proxyOptions = null,
    signal,
    forceRefresh = false,
    timeoutMs = CHATGPT_DISCOVERY_TIMEOUT_MS,
  } = options;

  pruneExpiredCatalogs();

  const token = credentials?.accessToken;
  if (!token) return { models: [], warning: "ChatGPT access token is missing." };

  const key = cacheKey(token);
  const cached = forceRefresh ? null : catalogCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return { models: cached.models };

  const failed = forceRefresh ? null : failureCache.get(key);
  if (failed && failed.until > Date.now()) return { models: [], warning: failed.warning };
  const shared = inFlightDiscoveries.get(key);
  if (shared) return shared;

  const deadline = AbortSignal.timeout(timeoutMs);
  const discovery = (async () => { try {
    const response = await fetchFn(
      CHATGPT_MODELS_URL,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      },
      proxyOptions,
    );
    // The status only: an upstream error body may name the account.
    if (!response.ok) return { models: [], warning: `ChatGPT model discovery failed (${response.status})` };
    const models = parseChatgptModels(await response.json());
    if (!models.length) return { models: [], warning: "ChatGPT returned no selectable models." };
    const published = models.map((model) => ({ ...model, capabilities: withLiveCapabilities(model) }));
    rememberCatalog(token, published);
    return { models: published };
  } catch (error) {
    return { models: [], warning: `ChatGPT model discovery failed: ${describeFailure(error)}` };
  } })().then((result) => {
    if (result.models.length) failureCache.delete(key);
    else failureCache.set(key, { until: Date.now() + FAILURE_COOLDOWN_MS, warning: result.warning });
    return result;
  }).finally(() => inFlightDiscoveries.delete(key));
  inFlightDiscoveries.set(key, discovery);
  return discovery;
}
