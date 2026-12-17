// xAI live model discovery.
//
// GET https://api.x.ai/v1/models returns the current catalog with rich metadata
// (context_length, aliases, integer token prices incl. long-context tiers and
// capabilities.reasoning_effort). parseXaiModels maps it onto registry-shaped
// entries.
//
// The wire format is not per model: the xai transport keeps Chat Completions as
// the base lane and only grok-4.20-multi-agent-0309 is Responses-only
// (providers/registry/xai.js), so a live entry never declares a format itself.
//
// The curated registry entries stay the offline fallback; the dashboard provider
// page and GET /v1/models resolve this catalog live.
//
// Mirrors grokCliModels.js: pure parse + resolve with refresh-on-401/403 and
// warnings instead of throws, so callers fall back to the static catalog. A
// successful listing is cached per credential, as for the Cursor and Copilot
// catalogs.

import { createHash } from "node:crypto";
import { deriveModelName } from "../providers/models/namePatterns.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { refreshProviderCredentials } from "./oauthCredentialManager.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";

export const XAI_MODELS_URL = "https://api.x.ai/v1/models";

const CACHE_TTL_MS = 5 * 60 * 1000;
const catalogCache = new Map();

// Hashed so the credential is not held as a map key.
const cacheKey = (token) => createHash("sha256").update(`xai:${token}`).digest("hex");

export function clearXaiModelCache() {
  catalogCache.clear();
}

export const xaiModelCacheSize = () => catalogCache.size;

function rememberCatalog(token, models) {
  const now = Date.now();
  for (const [key, entry] of catalogCache) {
    if (entry.expiresAt <= now) catalogCache.delete(key);
  }
  catalogCache.set(cacheKey(token), { expiresAt: now + CACHE_TTL_MS, models });
}

// Error messages can quote response bodies, addresses or proxy credentials, so
// only the category is reported.
function describeFailure(error) {
  if (error instanceof SyntaxError) return "invalid JSON in response";
  if (error?.name === "AbortError" || error?.name === "TimeoutError") return "timed out";
  return "request failed";
}

// Kinds the live /v1/models catalog does not serve: the stt and tts models live
// on their own endpoints. Their curated entries stay the fallback, as do the
// curated media models the live catalog does not list.
const CURATED_FALLBACK_KINDS = new Set(["stt", "tts", "image", "video"]);

// Live integer token price -> $/1M tokens. Verified against the docs.x.ai
// pricing table: grok-4.7 prompt_text_token_price 20000 = $2.00/1M input.
const TOKEN_PRICE_PER_MILLION_DIVISOR = 10000;

const XAI_LLM_MODEL_PATTERN = /^grok-(?:\d|code)/i;
const XAI_IMAGE_MODEL_PATTERN = /^grok-imagine-image/i;
const XAI_VIDEO_MODEL_PATTERN = /^grok-imagine-video/i;
// An image or video id is never a chat model, whatever its prefix says.
const XAI_MEDIA_MODEL_PATTERN = /image|video/i;
const IMAGE_MODEL_PARAMS = ["n", "response_format"];
const VIDEO_MODEL_PARAMS = ["duration", "aspect_ratio", "resolution"];

function toMillionTokenRate(value) {
  const price = Number(value);
  return Number.isFinite(price) && price >= 0 ? price / TOKEN_PRICE_PER_MILLION_DIVISOR : null;
}

// Pricing shape matches providers/pricing.js rates ($/1M, long_context tier).
// Image input bills at the text-input rate on every current model, so the
// prompt_image_token_price field carries no extra information and is dropped.
function parseXaiTokenPricing(item) {
  const input = toMillionTokenRate(item.prompt_text_token_price);
  const output = toMillionTokenRate(item.completion_text_token_price);
  if (input === null || output === null) return null;
  const pricing = { input, output };
  const cached = toMillionTokenRate(item.cached_prompt_text_token_price);
  if (cached !== null) pricing.cached = cached;
  const longInput = toMillionTokenRate(item.prompt_text_token_price_long_context);
  const longOutput = toMillionTokenRate(item.completion_text_token_price_long_context);
  const threshold = Number(item.long_context_threshold);
  if (longInput !== null && longOutput !== null && Number.isFinite(threshold) && threshold > 0) {
    pricing.long_context = { threshold, input: longInput, output: longOutput };
    const longCached = toMillionTokenRate(item.cached_prompt_text_token_price_long_context);
    if (longCached !== null) pricing.long_context.cached = longCached;
  }
  return pricing;
}

/**
 * Map the live catalog onto registry-shaped entries.
 *
 * The wire format is not per model, so an entry carries no targetFormat or
 * supportedFormats: the xai transport decides the lane (Chat Completions for
 * every model, Responses only for grok-4.20-multi-agent-0309).
 */
export function parseXaiModels(data) {
  const entries = Array.isArray(data) ? data : data?.data ?? data?.models ?? [];
  if (!Array.isArray(entries)) return [];
  const seen = new Set();
  const models = [];

  for (const item of entries) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const model = { id, name: deriveModelName(id) };
    const contextLength = Number(item.context_length);
    if (Number.isFinite(contextLength) && contextLength > 0) model.contextLength = contextLength;
    if (Array.isArray(item.aliases)) {
      const aliases = item.aliases.filter((alias) => typeof alias === "string" && alias.trim());
      if (aliases.length) model.aliases = aliases;
    }

    if (XAI_IMAGE_MODEL_PATTERN.test(id)) {
      model.kind = "image";
      model.params = IMAGE_MODEL_PARAMS;
    } else if (XAI_VIDEO_MODEL_PATTERN.test(id)) {
      model.kind = "video";
      model.params = VIDEO_MODEL_PARAMS;
    } else if (XAI_LLM_MODEL_PATTERN.test(id) && !XAI_MEDIA_MODEL_PATTERN.test(id)) {
      const pricing = parseXaiTokenPricing(item);
      if (pricing) model.pricing = pricing;
      const efforts = item.capabilities?.reasoning_effort;
      if (Array.isArray(efforts) && efforts.length) model.reasoningEfforts = [...efforts];
      const defaultEffort = item.capabilities?.default_reasoning_effort;
      if (typeof defaultEffort === "string" && defaultEffort) model.defaultReasoningEffort = defaultEffort;
    } else {
      // Unknown family (e.g. voice models on their own endpoints): not listed.
      continue;
    }
    models.push(model);
  }

  return models;
}

/**
 * Merge the live catalog with the curated registry entries.
 *
 * The live catalog owns the chat lineup: a model xAI retired must leave the
 * listing. The kinds it does not serve (stt, tts) and the media models it
 * does not list stay, with the curated entry as their fallback.
 */
export function mergeCuratedXaiModels(liveModels, curatedModels) {
  const liveIds = new Set((liveModels || []).map((model) => model?.id));
  const missingCurated = (curatedModels || []).filter((model) =>
    model?.id && CURATED_FALLBACK_KINDS.has(model.kind) && !liveIds.has(model.id));
  return [...(liveModels || []), ...missingCurated];
}

// The static table knows the modalities and the thinking format of a model; the
// live catalog knows its context window. Merging keeps both: the listing
// publishes one capability set and the live window wins.
function withLiveCapabilities(model) {
  const caps = getCapabilitiesForModel("xai", model.id);
  if (!Number.isFinite(model.contextLength)) return { ...caps };
  return { ...caps, contextWindow: model.contextLength };
}

export async function resolveXaiModels(credentials, options = {}) {
  const {
    fetchFn = proxyAwareFetch,
    log = console,
    proxyOptions = null,
    onCredentialsRefreshed,
    forceRefresh = false,
  } = options;
  let accessToken = credentials?.accessToken || credentials?.apiKey;
  if (!accessToken) return { models: [], warning: "xAI access token or API key is missing." };

  const cached = forceRefresh ? null : catalogCache.get(cacheKey(accessToken));
  if (cached && cached.expiresAt > Date.now()) return { models: cached.models };

  const request = (token) => fetchFn(
    XAI_MODELS_URL,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
    },
    proxyOptions,
  );

  try {
    let response = await request(accessToken);
    if ((response.status === 401 || response.status === 403) && credentials?.refreshToken) {
      const refreshed = await refreshProviderCredentials("xai", credentials, log);
      if (refreshed?.accessToken) {
        accessToken = refreshed.accessToken;
        try {
          await onCredentialsRefreshed?.(refreshed);
        } catch (error) {
          log?.warn?.("xAI credential persistence failed", { errorName: error?.name });
        }
        response = await request(accessToken);
      }
    }

    if (!response.ok) {
      // The status only: an upstream error body may name the account or team.
      return { models: [], warning: `xAI model discovery failed (${response.status})` };
    }

    const parsed = parseXaiModels(await response.json());
    if (!parsed.length) return { models: [], warning: "xAI returned no selectable models." };
    const models = parsed.map((model) => ({ ...model, capabilities: withLiveCapabilities(model) }));
    rememberCatalog(accessToken, models);
    return { models };
  } catch (error) {
    return { models: [], warning: `xAI model discovery failed: ${describeFailure(error)}` };
  }
}
