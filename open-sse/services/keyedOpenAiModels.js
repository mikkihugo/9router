// Live model listing for keyed OpenAI-style providers.
//
// Each provider here answers GET <base>/models with {data:[{id, ...}]} once it
// gets the connection's key (Agnes: a keyless call is 401 "Token not provided").
// /v1/models and the dashboard import both read KEYED_OPENAI_MODELS_URL_BY_PROVIDER,
// so the gateway's list and the dashboard's list come from the same URL.
//
// The listing has no type field. Ids that name an image, video, audio, speech,
// embedding, rerank or moderation model are left out of the chat list, because these registry entries
// only declare a chat transport (Agnes lists agnes-image-* and agnes-video-*).
//
// Consumer: LIVE_MODEL_RESOLVERS in src/app/api/v1/models/route.js and
// PROVIDER_MODELS_CONFIG in src/app/api/providers/[id]/models/route.js.
// Falsifier: a model the account has (for example agnes-3.0-pro) is missing from
// /v1/models while GET <base>/models with the same key lists it.

import { createHash } from "node:crypto";
import { deriveModelName } from "../providers/models/namePatterns.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";

// URLs match each provider registry's validateUrl.
export const KEYED_OPENAI_MODELS_URL_BY_PROVIDER = Object.freeze({
  agnes: "https://apihub.agnes-ai.com/v1/models",
  baidu: "https://qianfan.baidubce.com/v2/models",
  bazaarlink: "https://bazaarlink.ai/api/v1/models",
  bluesminds: "https://api.bluesminds.com/v1/models",
  deeprelay: "https://api.deeprelay.ai/v1/models",
  featherless: "https://api.featherless.ai/v1/models",
  "kilo-gateway": "https://api.kilo.ai/api/gateway/models",
  llm7: "https://api.llm7.io/v1/models",
  morph: "https://api.morphllm.com/v1/models",
  poolside: "https://inference.poolside.ai/v1/models",
  // Token-plan keys (sk-sp-) only work on the token-plan host (see registry/qwencloud.js).
  qwencloud: "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1/models",
  sambanova: "https://api.sambanova.ai/v1/models",
  sensenova: "https://token.sensenova.cn/v1/models",
  "sensenova-intl": "https://token.sensenova.ai/v1/models",
  tencent: "https://api.hunyuan.cloud.tencent.com/v1/models",
  "xiaomi-mimo": "https://api.xiaomimimo.com/v1/models",
});

// Bounds the request and the body read so a stalled provider cannot hold up /v1/models.
export const KEYED_MODELS_DISCOVERY_TIMEOUT_MS = 8 * 1000;
const CACHE_TTL_MS = 5 * 60 * 1000;
// A failed listing is remembered this long, so a stalled or refusing provider
// costs one bounded call per minute instead of one per /v1/models request.
export const FAILURE_COOLDOWN_MS = 60 * 1000;
// One entry per provider and key; the cap keeps a busy gateway from growing the cache.
export const MAX_CACHED_CATALOGS = 64;
const NON_CHAT_MODEL_PATTERN = /(?:^|[-_/.])(?:image|images|video|audio|tts|speech|whisper|embed|embedding|embeddings|rerank|reranker|moderation)(?:$|[-_/.\d])/i;

const catalogCache = new Map();

/**
 * Whether a live listing must be skipped for this resolved proxy configuration:
 * unreadable proxy settings, or a configured pool that resolves to nothing, would
 * otherwise send the key directly (#4333). Callers fall back to the static list.
 * @param {{source?: string, proxyPoolId?: string}|null|undefined} proxyConfig from resolveConnectionProxyConfig
 * @returns {boolean} true when the listing must not be fetched
 */
export function isListingProxyUnusable(proxyConfig) {
  return proxyConfig?.source === "error" || (proxyConfig?.source === "none" && Boolean(proxyConfig?.proxyPoolId));
}

// Hashed so the key is not held as a map key.
const cacheKey = (providerId, token) => createHash("sha256").update(`${providerId}:${token}`).digest("hex");

export function clearKeyedOpenAiModelCache() {
  catalogCache.clear();
}

function pruneExpiredCatalogs(now = Date.now()) {
  for (const [key, entry] of catalogCache) {
    if (entry.expiresAt <= now) catalogCache.delete(key);
  }
}

function rememberCatalog(key, entry, ttlMs) {
  const now = Date.now();
  pruneExpiredCatalogs(now);
  // Delete first so an updated entry moves to the end of the eviction order.
  catalogCache.delete(key);
  catalogCache.set(key, { ...entry, expiresAt: now + ttlMs });
  while (catalogCache.size > MAX_CACHED_CATALOGS) {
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
 * Chat model ids from an OpenAI-style listing, deduplicated, in listing order.
 * @param {unknown} data parsed GET <base>/models body
 * @returns {string[]} model ids
 */
export function parseKeyedOpenAiModelIds(data) {
  const entries = Array.isArray(data) ? data : data?.data ?? data?.models ?? data?.results ?? [];
  if (!Array.isArray(entries)) return [];
  const seen = new Set();
  for (const item of entries) {
    const id = typeof item === "string" ? item.trim() : typeof item?.id === "string" ? item.id.trim() : "";
    if (id && !NON_CHAT_MODEL_PATTERN.test(id)) seen.add(id);
  }
  return [...seen];
}

/**
 * List the chat models one connection's key can use.
 * @param {string} providerId a key of KEYED_OPENAI_MODELS_URL_BY_PROVIDER
 * @param {{apiKey?: string, accessToken?: string}} credentials connection credentials
 * @param {{fetchFn?: Function, proxyOptions?: object|null, signal?: AbortSignal, forceRefresh?: boolean, timeoutMs?: number}} [options]
 * @returns {Promise<{models: Array<{id: string, name: string, capabilities: object}>, warning?: string}>}
 */
export async function resolveKeyedOpenAiModels(providerId, credentials, options = {}) {
  const {
    fetchFn = proxyAwareFetch,
    proxyOptions = null,
    signal,
    forceRefresh = false,
    timeoutMs = KEYED_MODELS_DISCOVERY_TIMEOUT_MS,
  } = options;

  const url = KEYED_OPENAI_MODELS_URL_BY_PROVIDER[providerId];
  if (!url) return { models: [], warning: `${providerId} has no keyed model listing.` };
  const token = credentials?.apiKey || credentials?.accessToken;
  if (!token) return { models: [], warning: `${providerId} API key is missing.` };

  pruneExpiredCatalogs();
  const key = cacheKey(providerId, token);
  const cached = forceRefresh ? null : catalogCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.warning ? { models: [], warning: cached.warning } : { models: cached.models };
  }
  const fail = (warning) => {
    rememberCatalog(key, { models: [], warning }, FAILURE_COOLDOWN_MS);
    return { models: [], warning };
  };

  const deadline = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetchFn(
      url,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      },
      proxyOptions,
    );
    // The status only: an upstream error body may name the account.
    if (!response.ok) return fail(`${providerId} model discovery failed (${response.status})`);
    const ids = parseKeyedOpenAiModelIds(await response.json());
    if (!ids.length) return fail(`${providerId} returned no chat models.`);
    const models = ids.map((id) => ({
      id,
      name: deriveModelName(id),
      capabilities: { ...getCapabilitiesForModel(providerId, id) },
    }));
    rememberCatalog(key, { models }, CACHE_TTL_MS);
    return { models };
  } catch (error) {
    // A caller's own abort is not the provider's failure: do not cool down for it.
    const warning = `${providerId} model discovery failed: ${describeFailure(error)}`;
    return signal?.aborted ? { models: [], warning } : fail(warning);
  }
}
