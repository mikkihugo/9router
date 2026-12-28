import { PROVIDER_MODELS, PROVIDER_ID_TO_ALIAS, getModelKind, getModelUpstreamId } from "@/shared/constants/models";
import {
  ALIAS_TO_ID,
  AI_PROVIDERS,
  FREE_PROVIDERS,
  getProviderAlias,
  isAnthropicCompatibleProvider,
  isOpenAICompatibleProvider,
} from "@/shared/constants/providers";
import { getProviderConnections, getCombos, getCustomModels, getModelAliases } from "@/lib/localDb";
import { servedKindsByProvider } from "@/lib/connectionServiceKinds.js";
import { getDisabledModels } from "@/lib/disabledModelsDb";
import { getKeyAccessContext, filterModelsListForKey } from "@/sse/services/keyAccess.js";
import { resolveKiroModels } from "open-sse/services/kiroModels.js";
import { resolveKimchiModels } from "open-sse/services/kimchiModels.js";
import { resolveQoderModels, routableQoderModels } from "open-sse/services/qoderModels.js";
import { resolveOllamaCloudModels, normalizeOllamaCloudModelId, ollamaCloudAccountModelId } from "open-sse/services/ollamaCloudModels.js";
import { resolveCopilotModels } from "open-sse/services/copilotModels.js";
import { resolveClinepassModels, resolveClineModels } from "open-sse/services/clinepassModels.js";
import { resolveCodexModels } from "open-sse/services/codexModels.js";
import { resolveChatgptModels } from "open-sse/services/chatgptModels.js";
import {
  getSubscriptionModelMetadata,
  subscriptionWindowFields,
  withSubscriptionFallback,
} from "@/lib/modelCatalog/subscriptionMetadata.js";
import { resolveGrokCliModels } from "open-sse/services/grokCliModels.js";
import { resolveXaiModels, mergeCuratedXaiModels } from "open-sse/services/xaiModels.js";
import { resolveKimiModels, mergeCuratedKimiModels } from "open-sse/services/kimiModels.js";
import { resolveCursorModels } from "open-sse/services/cursorModels.js";
import { resolveZedModels } from "open-sse/shared/zedAuth.js";
import { resolveCommandCodeModels } from "open-sse/services/commandcodeModels.js";
import { resolveMuseModels } from "open-sse/services/museModels.js";
import {
  KEYED_OPENAI_MODELS_URL_BY_PROVIDER,
  isListingProxyUnusable,
  resolveKeyedOpenAiModels,
} from "open-sse/services/keyedOpenAiModels.js";
import { resolveMiniMaxModels } from "open-sse/services/minimaxModels.js";
import { isMuseCliConnection } from "open-sse/services/museCli.js";
import { resolveMuseCliModels } from "open-sse/services/museCliModels.js";
import { updateProviderCredentials } from "@/sse/services/tokenRefresh";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { capabilitiesFromServiceKind, getCapabilitiesForModel, aggregateComboCapabilities } from "open-sse/providers/capabilities.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import { getAzureDeploymentPool } from "open-sse/providers/azureDeployment.js";

// Qoder shares one live resolver across intl (qoder) and CN (qoder-cn); the
// credentials carry the provider id so qoderModels picks the right region's
// catalog endpoint.
async function resolveQoderLiveModels(conn, provider) {
  const result = await resolveQoderModels({
    provider,
    accessToken: conn.accessToken,
    // PAT (pt-...) connections keep the token in apiKey; without it the live
    // catalog silently fails and /v1/models falls back to the static list.
    apiKey: conn.apiKey,
    refreshToken: conn.refreshToken,
    email: conn.email,
    displayName: conn.displayName,
    providerSpecificData: conn.providerSpecificData || {}
  });
  // Visible + hidden (enable:false) catalog keys — chat routes all of them.
  const models = routableQoderModels(result);
  if (!models.length) return null;
  return { models: models.map((m) => ({ id: m.id, name: m.name })) };
}

// Combo seats use UI aliases; the model registry also has transport aliases.
// Capability overrides and catalog limits are keyed by provider id.
const ALIAS_TO_PROVIDER_ID = {
  ...Object.fromEntries(
    Object.entries(PROVIDER_ID_TO_ALIAS).map(([id, alias]) => [alias, id])
  ),
  ...ALIAS_TO_ID,
};

function resolveSubscriptionMetadata(providerId, modelId, metadataById) {
  const extended = providerId === "codex" && modelId.endsWith("[1m]");
  const upstreamId = extended ? getModelUpstreamId(PROVIDER_ID_TO_ALIAS[providerId], modelId) : modelId;
  const native = withSubscriptionFallback(providerId, upstreamId, metadataById?.get(upstreamId));
  if (!extended) return native;
  if (!native?.maxContextWindow) return null;
  return { ...native, capabilities: { ...native.capabilities, contextWindow: native.maxContextWindow } };
}

// OpenRouter's discovery schema reads the token limits from a nested
// `top_provider` object, not from the top-level snake_case fields those clients
// also accept. Without it an OpenRouter-format client (the opencode discovery
// provider) falls back to its own per-model table and sizes the conversation
// wrong. The same values as `context_length` / `max_completion_tokens`, so the
// two shapes cannot disagree; a field is omitted only when that limit is not
// known, which leaves the client's own fallback in charge rather than inventing
// a number.
function tokenLimits(model) {
  const topProvider = {};
  if (Number.isFinite(model.context_length)) topProvider.context_length = model.context_length;
  if (Number.isFinite(model.max_completion_tokens)) topProvider.max_completion_tokens = model.max_completion_tokens;
  return topProvider;
}

function comboSeatCapabilities(seat, cloudCatalog, cloudAliases, subscriptionByAlias) {
  const slash = seat.indexOf("/");
  if (slash <= 0) return null;
  const alias = seat.slice(0, slash);
  // Strip a trailing thinking-level override like "(max)" or "(high)" before the
  // capability lookup — it is not part of the model id. Otherwise the lookup
  // misses the provider-scoped catalog entry and falls through to a default.
  const model = seat.slice(slash + 1).replace(/\([^()]+\)\s*$/, "").trim();
  if (cloudAliases.has(alias)) {
    const caps = cloudCatalog.get(normalizeOllamaCloudModelId(model));
    return { ...caps, contextWindow: caps?.contextWindow, maxOutput: caps?.maxOutput };
  }
  const subscription = subscriptionByAlias.get(alias);
  const providerId = subscription?.providerId || ALIAS_TO_PROVIDER_ID[alias] || alias;
  const native = resolveSubscriptionMetadata(providerId, model, subscription?.metadataById);
  return {
    ...getCapabilitiesForModel(providerId, model),
    ...native?.capabilities,
    maxContextWindow: native?.maxContextWindow,
    contextWindows: native?.contextWindows,
  };
}

// The connection's proxy for a live listing, or null when the listing must be
// skipped (see isListingProxyUnusable); skipping falls back to the static list.
async function resolveListingProxyOptions(conn, options) {
  const proxyOptions = options?.proxyOptions ?? await resolveConnectionProxyConfig(conn.providerSpecificData || {});
  return isListingProxyUnusable(proxyOptions) ? null : proxyOptions;
}

// Live listing for a key-listed OpenAI-style provider, through the connection's proxy.
async function resolveKeyedLiveModels(providerId, conn, options) {
  const proxyOptions = await resolveListingProxyOptions(conn, options);
  if (!proxyOptions) return null;
  const result = await resolveKeyedOpenAiModels(providerId, conn, { signal: options?.signal, proxyOptions });
  return result.models.length ? { models: result.models } : null;
}

// Per-provider live model resolvers. Each receives a connection record and
// returns { models: [{ id, name? }, ...] } | null on failure.
// Adding a provider here makes /v1/models prefer the live catalog for it.
const LIVE_MODEL_RESOLVERS = {
  ...Object.fromEntries(
    Object.keys(KEYED_OPENAI_MODELS_URL_BY_PROVIDER).map((providerId) => [
      providerId,
      (conn, options) => resolveKeyedLiveModels(providerId, conn, options),
    ]),
  ),
  ollama: resolveOllamaCloudModels,
  minimax: (conn) => resolveMiniMaxModels(conn),
  opencode: async (conn) => {
    try {
      const res = await fetch("https://opencode.ai/zen/v1/models", {
        headers: { "x-opencode-client": "desktop" },
        cache: "no-store",
      });
      if (!res.ok) return null;
      const data = await res.json();
      const raw = Array.isArray(data?.models) ? data.models : Array.isArray(data?.data) ? data.data : [];
      const KNOWN_FREE = new Set(["big-pickle"]);
      const DEAD = new Set(["deepseek-v4-flash-free"]);
      const models = raw
        .filter((m) => {
          const id = m?.id || m?.name;
          if (typeof id !== "string") return false;
          return id.endsWith("-free") || KNOWN_FREE.has(id);
        })
        .filter((m) => !DEAD.has(m?.id || m?.name))
        .map((m) => {
          const id = m.id || m.name;
          const caps = {};
          if (m.limit?.context) caps.contextWindow = m.limit.context;
          if (m.limit?.output) caps.maxOutput = m.limit.output;
          if (m.capabilities?.reasoning?.supported) caps.reasoning = true;
          if (m.capabilities?.tools?.supported) caps.tools = true;
          return { id, name: m.name || id, capabilities: Object.keys(caps).length ? caps : undefined };
        });
      return models.length ? { models } : null;
    } catch {
      return null;
    }
  },
  kiro: async (conn) => {
    const result = await resolveKiroModels({
      accessToken: conn.accessToken,
      refreshToken: conn.refreshToken,
      providerSpecificData: conn.providerSpecificData || {}
    }, { log: console });
    return result?.models?.length ? { models: result.models } : null;
  },
  qoder: async (conn) => resolveQoderLiveModels(conn, "qoder"),
  "qoder-cn": async (conn) => resolveQoderLiveModels(conn, "qoder-cn"),
  kimchi: async (conn) => {
    const result = await resolveKimchiModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
      providerSpecificData: conn.providerSpecificData || {}
    }, { log: console });
    return result?.models?.length ? { models: result.models } : null;
  },
  github: async (conn) => {
    const result = await resolveCopilotModels({
      accessToken: conn.accessToken,
      refreshToken: conn.refreshToken,
      providerSpecificData: conn.providerSpecificData || {}
    }, {
      log: console,
      onCredentialsRefreshed: async (refreshed) => {
        await updateProviderCredentials(conn.id, {
          copilotToken: refreshed.copilotToken,
          copilotTokenExpiresAt: refreshed.copilotTokenExpiresAt,
          existingProviderSpecificData: conn.providerSpecificData || {},
        });
      },
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  clinepass: async (conn) => {
    const result = await resolveClinepassModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  cline: async (conn) => {
    const result = await resolveClineModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  "grok-cli": async (conn, { signal, proxyOptions } = {}) => {
    const result = await resolveGrokCliModels({
      ...conn,
      connectionId: conn.id,
    }, {
      log: console,
      signal,
      proxyOptions,
      onCredentialsRefreshed: async (refreshed) => {
        await updateProviderCredentials(conn.id, {
          ...refreshed,
          existingProviderSpecificData: conn.providerSpecificData || {},
        });
      },
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  // xAI serves its catalog from GET https://api.x.ai/v1/models with Bearer
  // auth. The live entries carry the context window, the other ids xAI accepts
  // for a model, its effort values and its list prices; the curated
  // stt/tts/media entries stay the fallback for the kinds the live catalog
  // does not serve.
  xai: async (conn) => {
    const proxy = await resolveConnectionProxyConfig(conn.providerSpecificData || {});
    // A failed proxy resolution must not fall through to a direct request.
    if (proxy.source === "error") return null;
    const result = await resolveXaiModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
      refreshToken: conn.refreshToken,
      providerSpecificData: conn.providerSpecificData || {},
    }, {
      log: console,
      proxyOptions: {
        connectionProxyEnabled: proxy.connectionProxyEnabled === true,
        connectionProxyUrl: proxy.connectionProxyUrl || "",
        connectionNoProxy: proxy.connectionNoProxy || "",
        vercelRelayUrl: proxy.vercelRelayUrl || "",
        strictProxy: proxy.strictProxy === true,
        // The pool the connection names marks a proxy as intended: with a strict
        // pool that resolved to nothing, proxyAwareFetch refuses instead of
        // leaving over the direct address.
        proxyPoolId: proxy.proxyPoolId || undefined,
      },
      onCredentialsRefreshed: async (refreshed) => {
        await updateProviderCredentials(conn.id, {
          ...refreshed,
          existingProviderSpecificData: conn.providerSpecificData || {},
        });
      },
    });
    if (!result?.models?.length) return null;
    return { models: mergeCuratedXaiModels(result.models, PROVIDER_MODELS.xai || []) };
  },
  // The ChatGPT plan roster: the signed-in account's own model catalog, read
  // from GET https://api.openai.com/v1/models with the plan token. It replaces
  // the curated registry list; that list stays the offline fallback.
  chatgpt: async (conn) => {
    const proxy = await resolveConnectionProxyConfig(conn.providerSpecificData || {});
    const result = await resolveChatgptModels(
      { accessToken: conn.accessToken },
      {
        proxyOptions: {
          connectionProxyEnabled: proxy.connectionProxyEnabled === true,
          connectionProxyUrl: proxy.connectionProxyUrl || "",
          connectionNoProxy: proxy.connectionNoProxy || "",
          vercelRelayUrl: proxy.vercelRelayUrl || "",
          strictProxy: proxy.strictProxy === true,
        },
      },
    );
    if (!result?.models?.length) return null;
    return { models: result.models };
  },
  // Kimi Code serves its catalog from GET https://api.kimi.com/coding/v1/models
  // with Bearer auth. The live rows carry the context window, the input
  // modalities and the thinking efforts of each model; the curated entries stay
  // the fallback for the platform lineup the Code catalog does not describe.
  kimi: async (conn) => {
    const proxy = await resolveConnectionProxyConfig(conn.providerSpecificData || {});
    const result = await resolveKimiModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
      providerSpecificData: conn.providerSpecificData || {},
    }, {
      log: console,
      proxyOptions: {
        connectionProxyEnabled: proxy.connectionProxyEnabled === true,
        connectionProxyUrl: proxy.connectionProxyUrl || "",
        connectionNoProxy: proxy.connectionNoProxy || "",
        vercelRelayUrl: proxy.vercelRelayUrl || "",
        strictProxy: proxy.strictProxy === true,
      },
    });
    if (!result?.models?.length) return null;
    return { models: mergeCuratedKimiModels(result.models, PROVIDER_MODELS.kimi || []) };
  },
  muse: async (conn, options) => {
    if (isMuseCliConnection(conn)) {
      const result = await resolveMuseCliModels({ signal: options?.signal });
      return result.models.length ? { models: result.models } : null;
    }
    const proxyOptions = await resolveListingProxyOptions(conn, options);
    if (!proxyOptions) return null;
    const result = await resolveMuseModels(
      { accessToken: conn.accessToken, apiKey: conn.apiKey },
      { signal: options?.signal, proxyOptions },
    );
    return result.models.length ? { models: result.models } : null;
  },
  cursor: async (conn) => {
    const result = await resolveCursorModels({
      accessToken: conn.accessToken,
      providerSpecificData: conn.providerSpecificData || {},
    }, { log: console });
    return result?.models?.length ? { models: result.models } : null;
  },
  zed: async (conn) => {
    const result = await resolveZedModels({
      accessToken: conn.accessToken,
      providerSpecificData: conn.providerSpecificData || {},
    });
    if (!result?.models?.length) return null;
    return {
      models: result.models
        .filter((m) => !m.isDisabled)
        .map((m) => ({
          id: m.id,
          name: m.name,
          capabilities: m.supportsTools ? { tools: true } : undefined,
        })),
    };
  },
  // CommandCode's catalog is public and account-independent, so no per-connection
  // credentials are needed — the connection only has to exist and be active.
  commandcode: async () => {
    const result = await resolveCommandCodeModels();
    if (!result?.models?.length) return null;
    return { models: result.models.map(({ id, name }) => ({ id, name })) };
  },
};

// Bound the entire read, including proxy lookup and parsing. Both subscription
// reads start together, and listing never rotates a snapshot's credentials.
async function loadSubscriptionModels(provider, conn) {
  if (!conn) return null;
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, 3000);
  });
  const access = { ...conn, refreshToken: undefined };
  const resolver = provider === "codex" ? resolveCodexModels : LIVE_MODEL_RESOLVERS[provider];
  try {
    const discovery = async () => {
      const proxyOptions = await resolveConnectionProxyConfig(conn.providerSpecificData || {});
      const missingPool = proxyOptions.source === "none" && proxyOptions.proxyPoolId;
      if (controller.signal.aborted || proxyOptions.source === "error" || missingPool) return null;
      return resolver(access, { signal: controller.signal, proxyOptions });
    };
    return await Promise.race([discovery(), deadline]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const parseOpenAIStyleModels = (data) => {
  if (Array.isArray(data)) return data;
  return data?.data || data?.models || data?.results || [];
};

// Header sent by fetchCompatibleModelIds to detect cross-instance /models fetches
// and break recursive loops between 9router instances connected to each other.
const INTERNAL_MODELS_FETCH_HEADER = "x-9r-internal-models-fetch";

// LLM kind sentinel — combos/models with no explicit kind default to LLM
const LLM_KIND = "llm";

// Map per-model `type` field (in PROVIDER_MODELS) to service kind.
// Models without `type` are treated as LLM.
const MODEL_TYPE_TO_KIND = {
  image: "image",
  tts: "tts",
  embedding: "embedding",
  stt: "stt",
  imageToText: "imageToText",
  video: "video",
  decision: "systemone",
  systemone: "systemone",
  webSearch: "webSearch",
  unknown: "unknown",
};

function modelKind(model) {
  const k = model?.kind || model?.type;
  if (!k) return LLM_KIND;
  return MODEL_TYPE_TO_KIND[k] || LLM_KIND;
}

// For dynamic/unknown model IDs (compatible providers, alias map, custom models)
// fall back to provider-level kind matching when per-model type is unavailable.
function inferKindFromUnknownModelId(modelId) {
  const lower = String(modelId).toLowerCase();
  if (/embed/.test(lower)) return "embedding";
  if (/tts|speech|audio|voice/.test(lower)) return "tts";
  if (/image|imagen|dall-?e|flux|sdxl|sd-|stable-diffusion/.test(lower)) return "image";
  return LLM_KIND;
}

async function fetchCompatibleModelIds(connection) {
  if (!connection?.apiKey) return [];

  const baseUrl = typeof connection?.providerSpecificData?.baseUrl === "string"
    ? connection.providerSpecificData.baseUrl.trim().replace(/\/$/, "")
    : "";

  if (!baseUrl) return [];

  let url = `${baseUrl}/models`;
  const headers = {
    "Content-Type": "application/json",
  };

  if (isOpenAICompatibleProvider(connection.provider)) {
    headers.Authorization = `Bearer ${connection.apiKey}`;
  } else if (isAnthropicCompatibleProvider(connection.provider)) {
    if (url.endsWith("/messages/models")) {
      url = url.slice(0, -9);
    } else if (url.endsWith("/messages")) {
      url = `${url.slice(0, -9)}/models`;
    }
    headers["x-api-key"] = connection.apiKey;
    headers["anthropic-version"] = "2023-06-01";
    headers.Authorization = `Bearer ${connection.apiKey}`;
  } else {
    return [];
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    const response = await fetch(url, {
      method: "GET",
      headers: { ...headers, [INTERNAL_MODELS_FETCH_HEADER]: "1" },
      cache: "no-store",
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (!response.ok) return [];

    const data = await response.json();
    const rawModels = parseOpenAIStyleModels(data);

    return Array.from(
      new Set(
        rawModels
          .map((model) => model?.id || model?.name || model?.model)
          .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "")
      )
    );
  } catch {
    return [];
  }
}

// Provider matches kindFilter when its serviceKinds intersect the requested kinds.
// LLM is the default kind for providers missing serviceKinds.
function providerMatchesKinds(providerId, kindFilter) {
  const provider = AI_PROVIDERS[providerId];
  const kinds = Array.isArray(provider?.serviceKinds) && provider.serviceKinds.length > 0
    ? provider.serviceKinds
    : [LLM_KIND];
  return kindFilter.some((k) => kinds.includes(k));
}

// Combo matches kindFilter when its `kind` field is in the list.
// Combos with no kind are treated as LLM.
function comboMatchesKinds(combo, kindFilter) {
  const kind = combo?.kind || LLM_KIND;
  return kindFilter.includes(kind);
}

// Nested combo names are valid seats — the model selector exposes them and
// chat routing resolves them recursively — but a no-slash seat is otherwise
// treated as a literal model and publishes the 200k floor. Expand nested
// names (cycle-guarded) so the published window is the true min across the
// whole chain.
function comboSeatLimits(combo, combosByName, resolveCaps, visiting = new Set()) {
  const name = typeof combo?.name === "string" ? combo.name : null;
  if (name && visiting.has(name)) return {};
  if (name) visiting.add(name);
  const limits = [];
  try {
    for (const seat of Array.isArray(combo?.models) ? combo.models : []) {
      if (typeof seat !== "string") continue;
      const nested = !seat.includes("/") && combosByName.get(seat);
      limits.push(nested
        ? comboSeatLimits(nested, combosByName, resolveCaps, visiting)
        : resolveCaps(seat) || getCapabilitiesForModel(null, seat));
    }
  } finally {
    if (name) visiting.delete(name);
  }
  if (limits.length <= 1) return limits[0] || {};

  const knownMin = (values) => values.every(Number.isFinite) ? Math.min(...values) : undefined;
  const contextWindow = knownMin(limits.map(seat => seat.contextWindow));
  const maxOutput = knownMin(limits.map(seat => seat.maxOutput));
  const hasSelectableWindow = limits.some(seat => seat.maxContextWindow || seat.contextWindows?.length);
  const maxContextWindow = hasSelectableWindow ? knownMin(limits.map(seat =>
    seat.maxContextWindow ?? (seat.contextWindows?.length ? Math.max(...seat.contextWindows) : seat.contextWindow)
  )) : undefined;
  const commonWindows = limits[0].contextWindows?.filter(window =>
    limits.every(seat => seat.contextWindows?.includes(window))
  );
  return {
    contextWindow,
    maxOutput,
    maxContextWindow,
    contextWindows: commonWindows?.length ? commonWindows : undefined,
  };
}

/**
 * Build OpenAI-format models list filtered by service kinds.
 * @param {string[]} kindFilter - List of service kinds to include (e.g. ["llm"], ["webSearch","webFetch"]).
 */
export async function buildModelsList(kindFilter, options = {}) {
  // When this header is present, the /v1/models request came from another
  // 9router instance's fetchCompatibleModelIds — skip dynamic fetch to break
  // cross-instance recursive loops.
  const skipDynamicFetch = options.skipDynamicFetch === true;
  let connections = [];
  try {
    connections = await getProviderConnections();
    connections = connections.filter(c => c.isActive !== false);
  } catch (e) {
    console.log("Could not fetch providers, returning all models");
  }

  let combos = [];
  try {
    combos = await getCombos();
  } catch (e) {
    console.log("Could not fetch combos");
  }

  let customModels = [];
  try {
    customModels = await getCustomModels();
  } catch (e) {
    console.log("Could not fetch custom models");
  }

  let modelAliases = {};
  try {
    modelAliases = await getModelAliases();
  } catch (e) {
    console.log("Could not fetch model aliases");
  }

  let disabledByAlias = {};
  try {
    disabledByAlias = await getDisabledModels();
  } catch (e) {
    // Keep the GPT-5.6 review-only aliases hidden if their operator settings
    // cannot be read. An available settings read still controls these IDs.
    disabledByAlias = { cx: ["gpt-5.6-sol-review", "gpt-5.6-terra-review", "gpt-5.6-luna-review"] };
    console.log("Could not fetch disabled models");
  }
  const isDisabled = (alias, modelId) => Array.isArray(disabledByAlias[alias]) && disabledByAlias[alias].includes(modelId);

  const activeConnectionByProvider = new Map();
  const servedKinds = servedKindsByProvider(connections);
  for (const conn of connections) {
    if (!activeConnectionByProvider.has(conn.provider)) {
      activeConnectionByProvider.set(conn.provider, conn);
    }
  }

  // Include no-auth free providers (e.g. opencode) so their models are exposed in /v1/models
  for (const [id, provider] of Object.entries(FREE_PROVIDERS || {})) {
    if (provider?.noAuth && !activeConnectionByProvider.has(id)) {
      activeConnectionByProvider.set(id, {
        id: "noauth",
        provider: id,
        isActive: true,
      });
    }
  }

  const models = [];
  const subscriptionModels = kindFilter.includes(LLM_KIND) && !skipDynamicFetch
    ? new Map(["codex", "grok-cli"].map((id) => [id, loadSubscriptionModels(id, activeConnectionByProvider.get(id))]))
    : new Map();
  const subscriptionByProvider = new Map();
  const subscriptionByAlias = new Map();
  await Promise.all(["codex", "grok-cli"].map(async providerId => {
    const catalog = await subscriptionModels.get(providerId);
    const metadataById = new Map((catalog?.models || []).map(model => [model.id, getSubscriptionModelMetadata(model)]));
    subscriptionByProvider.set(providerId, metadataById);
    const prefix = activeConnectionByProvider.get(providerId)?.providerSpecificData?.prefix?.trim();
    for (const alias of [providerId, PROVIDER_ID_TO_ALIAS[providerId], getProviderAlias(providerId), prefix]) {
      if (alias) subscriptionByAlias.set(alias, { providerId, metadataById });
    }
  }));
  const combosByName = new Map(
    combos.filter((c) => typeof c?.name === "string").map((c) => [c.name, c]),
  );

  // Lookup map so aggregateComboCapabilities can recursively resolve nested combos
  const comboByName = Object.fromEntries(combos.map((c) => [c.name, c.models]));

  const cloudAliases = new Set(["ollama"]);
  for (const connection of connections) {
    if (connection?.provider === "ollama" && connection.providerSpecificData?.prefix) {
      cloudAliases.add(connection.providerSpecificData.prefix);
    }
  }
  const usesCloud = combos.some(combo => combo.models?.some(seat =>
    typeof seat === "string" && seat.includes("/") && cloudAliases.has(seat.split("/", 1)[0])));
  // Both passes must use the same snapshot even if a later read could recover details.
  let cloudCatalogSnapshot;
  const getCloudCatalog = () => (
    cloudCatalogSnapshot ??= resolveOllamaCloudModels(activeConnectionByProvider.get("ollama"))
  );
  let cloudCatalog = new Map();
  if (usesCloud && !skipDynamicFetch) {
    const catalog = await getCloudCatalog();
    cloudCatalog = new Map((catalog?.models || []).map(model => [model.id, model.capabilities]));
  }
  const resolveComboCaps = seat => comboSeatCapabilities(seat, cloudCatalog, cloudAliases, subscriptionByAlias);

  // Combos first (filtered by kind). Web combos expose `kind` so AI knows search vs fetch.
  for (const combo of combos) {
    if (!comboMatchesKinds(combo, kindFilter)) continue;
    const entry = {
      id: combo.name,
      object: "model",
      owned_by: "combo",
    };
    if (combo.kind === "webSearch" || combo.kind === "webFetch") {
      entry.kind = combo.kind;
    } else {
      const comboCaps = aggregateComboCapabilities(combo.models, comboByName, resolveComboCaps);

      // Any seat can serve the request, so the only window a combo can promise is
      // its smallest. Combo entries were the only models on this endpoint that
      // published no limits at all, which leaves a client to guess from the name —
      // and it guesses high (see the snake_case note on the per-provider path).
      const { contextWindow, maxOutput, maxContextWindow, contextWindows } = comboSeatLimits(combo, combosByName, resolveComboCaps);
      if (maxContextWindow) entry.max_context_length = maxContextWindow;
      if (contextWindows) entry.context_windows = contextWindows;
      if (Number.isFinite(contextWindow)) entry.context_length = contextWindow;
      if (Number.isFinite(maxOutput)) entry.max_completion_tokens = maxOutput;
      entry.top_provider = tokenLimits(entry);
      if (comboCaps) entry.capabilities = { ...comboCaps, contextWindow, maxOutput };
    }
    models.push(entry);
  }

  if (connections.length === 0) {
    // DB unavailable -> return static models, filtered by per-model kind
    for (const [alias, providerModels] of Object.entries(PROVIDER_MODELS)) {
      const providerId = ALIAS_TO_PROVIDER_ID[alias] || alias;
      if (!providerMatchesKinds(providerId, kindFilter)) continue;
      const isOllamaCloud = providerId === "ollama";
      const listedIds = new Set();
      for (const model of providerModels) {
        if (!kindFilter.includes(modelKind(model))) continue;
        const modelId = isOllamaCloud ? normalizeOllamaCloudModelId(model.id) : model.id;
        const disabled = isOllamaCloud && [alias, providerId].some(key =>
          disabledByAlias[key]?.some?.(id => normalizeOllamaCloudModelId(id) === modelId));
        if (disabled || isDisabled(alias, modelId) || isDisabled(providerId, modelId)) continue;
        if (isOllamaCloud && listedIds.has(modelId)) continue;
        if (isOllamaCloud) listedIds.add(modelId);
        const native = resolveSubscriptionMetadata(providerId, modelId);
        models.push({
          id: `${alias}/${modelId}`,
          object: "model",
          owned_by: alias,
          ...(!isOllamaCloud && { capabilities: { ...getCapabilitiesForModel(alias, modelId), ...native?.capabilities } }),
          ...subscriptionWindowFields(native),
        });
      }
    }

    for (const customModel of customModels) {
      if (!customModel?.id || (customModel.type && customModel.type !== "llm")) continue;
      // Custom models without active connection are LLM-only by current schema
      if (!kindFilter.includes(LLM_KIND)) continue;
      const providerAlias = customModel.providerAlias;
      if (!providerAlias) continue;

      const rawId = String(customModel.id).trim();
      const modelId = providerAlias === "ollama" ? normalizeOllamaCloudModelId(rawId) : rawId;
      if (!modelId) continue;
      if (providerAlias === "ollama" && models.some(model => model.id === `${providerAlias}/${modelId}`)) continue;

      models.push({
        id: `${providerAlias}/${modelId}`,
        object: "model",
        owned_by: providerAlias,
      });
    }
  } else {
    for (const [providerId, conn] of activeConnectionByProvider.entries()) {
      const scoped = servedKinds.get(providerId);
      const providerKindFilter = scoped ? kindFilter.filter((kind) => scoped.has(kind)) : kindFilter;
      if (providerKindFilter.length === 0 || !providerMatchesKinds(providerId, providerKindFilter)) continue;

      const staticAlias = PROVIDER_ID_TO_ALIAS[providerId] || providerId;
      const outputAlias = (
        conn?.providerSpecificData?.prefix
        || getProviderAlias(providerId)
        || staticAlias
      ).trim();
      const isOllamaCloud = providerId === "ollama";
      const providerAliases = [outputAlias, staticAlias, providerId];
      const canonicalId = (id) => {
        if (typeof id !== "string") return id;
        const prefix = providerAliases.find(alias => id.startsWith(`${alias}/`));
        const modelId = prefix ? id.slice(prefix.length + 1) : id;
        return isOllamaCloud ? normalizeOllamaCloudModelId(modelId) : modelId;
      };
      const disabledCloudIds = isOllamaCloud
        ? new Set(providerAliases.flatMap(alias =>
          Array.isArray(disabledByAlias[alias]) ? disabledByAlias[alias].map(canonicalId) : []))
        : null;
      const providerModels = PROVIDER_MODELS[staticAlias] || [];
      let enabledModels = conn?.providerSpecificData?.enabledModels;
      if (providerId === "azure") {
        const pooledModels = connections.filter((connection) => connection.provider === providerId)
          .flatMap((connection) => getAzureDeploymentPool(connection.providerSpecificData));
        enabledModels = [...(Array.isArray(enabledModels) ? enabledModels : []), ...pooledModels];
      }
      const hasExplicitEnabledModels =
        Array.isArray(enabledModels) && enabledModels.length > 0;
      const isCompatibleProvider =
        isOpenAICompatibleProvider(providerId) || isAnthropicCompatibleProvider(providerId);
      const catalogProvider = isCompatibleProvider ? outputAlias : providerId;

      // Build kind lookup for static models so we can filter even when only IDs are exposed
      const staticModelKindById = new Map(
        providerModels.map((m) => [isOllamaCloud ? canonicalId(m.id) : m.id, modelKind(m)])
      );
      let liveModelKindById = new Map();
      let liveCapabilitiesById = new Map();
      const subscriptionMetadataById = subscriptionByProvider.get(providerId);
      let liveThinkingById = new Map();
      // Preserve each xAI row's upstream aliases and metadata for publication.
      let liveEntriesById = new Map();

      let rawModelIds = hasExplicitEnabledModels
        ? Array.from(
            new Set(
              enabledModels.filter(modelId => typeof modelId === "string" && modelId.trim() !== "")
                .map(modelId => isOllamaCloud ? ollamaCloudAccountModelId(modelId, outputAlias) : modelId),
            ),
          )
        : providerModels.map((model) => model.id);

      if (isCompatibleProvider && rawModelIds.length === 0 && !skipDynamicFetch) {
        rawModelIds = await fetchCompatibleModelIds(conn);
      }

      // Config-driven live catalog override (e.g. Kiro returns dynamic
      // -thinking/-agentic variants per account). On failure, fall back to
      // whatever rawModelIds already holds.
      const liveResolver = LIVE_MODEL_RESOLVERS[providerId];
      const nativeModels = await subscriptionModels.get(providerId);
      if (liveResolver && (isOllamaCloud ? !skipDynamicFetch : !hasExplicitEnabledModels)) {
        try {
          const live = isOllamaCloud
            ? await getCloudCatalog()
            : providerId === "grok-cli" ? nativeModels : await liveResolver(conn);
          if (live?.models?.length) {
            if (!hasExplicitEnabledModels) rawModelIds = live.models.map((m) => m.id);
            liveThinkingById = new Map(live.models.filter((m) => m?.id && m.thinking).map((m) => [canonicalId(m.id), m.thinking]));
            liveModelKindById = new Map(
              live.models
                .filter((m) => m?.id)
                .map((m) => [canonicalId(m.id), modelKind(m)])
            );
            liveCapabilitiesById = new Map(
              live.models
                .filter((m) => m?.id && m.capabilities)
                .map((m) => [canonicalId(m.id), m.capabilities])
            );
            if (providerId === "xai") {
              liveEntriesById = new Map(
                live.models
                  .filter((m) => m?.id)
                  .map((m) => [m.id, m])
              );
            }
          }
        } catch (err) {
          console.log(`Live model fetch failed for ${providerId}: ${err?.message || err}`);
        }
      }

      const modelIds = rawModelIds.map(canonicalId)
        .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "");

      const customModelKindById = new Map();
      const customModelIds = customModels
        .filter((m) => {
          if (!m?.id) return false;
          const kind = getModelKind(m) || LLM_KIND;
          // imageToText custom models are vision-capable chat models: expose them
          // both in the default LLM list and in /v1/models/image-to-text.
          if (!providerKindFilter.includes(kind) && !(kind === "imageToText" && providerKindFilter.includes(LLM_KIND))) return false;
          const alias = m.providerAlias;
          return alias === staticAlias || alias === outputAlias || alias === providerId;
        })
        .map((m) => {
          const rawId = String(m.id).trim();
          const modelId = isOllamaCloud ? canonicalId(rawId) : rawId;
          if (modelId) customModelKindById.set(modelId, getModelKind(m) || LLM_KIND);
          return modelId;
        })
        .filter((modelId) => modelId !== "");

      const aliasModelIds = Object.values(modelAliases || {})
        .filter((fullModel) => {
          if (typeof fullModel !== "string" || !fullModel.includes("/")) return false;
          return (
            fullModel.startsWith(`${outputAlias}/`) ||
            fullModel.startsWith(`${staticAlias}/`) ||
            fullModel.startsWith(`${providerId}/`)
          );
        })
        .map(canonicalId)
        .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "");

      const mergedModelIds = new Set(isOllamaCloud && hasExplicitEnabledModels
        ? modelIds
        : [...modelIds, ...customModelIds, ...aliasModelIds]);

      for (const modelId of mergedModelIds) {
        // Resolve kind: prefer custom/live metadata, then static, then ID heuristics.
        const customKind = customModelKindById.get(modelId);
        const liveKind = liveModelKindById.get(modelId);
        const reportedKind = isOllamaCloud ? liveKind || customKind : customKind || liveKind;
        const fallbackKind = isOllamaCloud ? "unknown" : inferKindFromUnknownModelId(modelId);
        const kind = reportedKind || staticModelKindById.get(modelId) || fallbackKind;
        if (isOllamaCloud && kind === "embedding") continue;
        // imageToText custom models stay in the LLM list (vision-capable chat models)
        const allowAsLlm = kind === "imageToText" && providerKindFilter.includes(LLM_KIND);
        if (!providerKindFilter.includes(kind) && !allowAsLlm) continue;
        const disabled = disabledCloudIds
          ? disabledCloudIds.has(modelId)
          : providerAliases.some(alias => isDisabled(alias, modelId));
        if (disabled) continue;

        const model = {
          id: `${outputAlias}/${modelId}`,
          object: "model",
          owned_by: outputAlias,
        };
        // Live-catalog resolvers (kiro/qoder/github/clinepass) mostly only return
        // { id, name } — no per-model capability data. Fall back to the same
        // pattern-matched capabilities the dashboard uses (useModelCaps.js) so
        // dynamically-discovered LLM models still surface vision/reasoning/search/tools.
        const liveCaps = liveCapabilitiesById.get(modelId);
        const serviceCaps = capabilitiesFromServiceKind(customKind || liveKind);
        const native = kind === LLM_KIND
          ? resolveSubscriptionMetadata(providerId, modelId, subscriptionMetadataById)
          : null;
        const nativeCaps = native?.capabilities;
        const caps = nativeCaps
          ? { ...getCapabilitiesForModel(providerId, modelId, catalogProvider), ...liveCaps, ...nativeCaps }
          : liveCaps || serviceCaps || (kind === LLM_KIND && !isOllamaCloud ? getCapabilitiesForModel(providerId, modelId, catalogProvider) : null);
        Object.assign(model, subscriptionWindowFields(native));
        if (caps) model.capabilities = caps;
        if (liveThinkingById.has(modelId)) model.thinking = liveThinkingById.get(modelId);
        if (isOllamaCloud && kind === "systemone") {
          model.kind = kind;
          if (Number.isFinite(caps?.contextWindow)) model.context_length = caps.contextWindow;
        }
        // Token limits under the snake_case names the OpenAI/OpenRouter
        // convention uses. `capabilities.contextWindow` is camelCase and nested,
        // so clients matching context_length find nothing, fall back to guessing
        // the window from the model name, and guess high — a 372k model read as
        // 1.05M never reaches its compaction threshold and hard-fails upstream.
        // Emitted at top level because not every client recurses into nested
        // objects; the camelCase `capabilities` block stays for compatibility.
        if (kind === LLM_KIND || allowAsLlm) {
          let contextWindow = caps?.contextWindow;
          let maxOutput = caps?.maxOutput;
          // Live-catalog and service-kind capabilities are usually partial
          // (often just { tools: true }), so fill the gaps from the static
          // table rather than emitting null and leaving clients to guess.
          if (!isOllamaCloud && (!Number.isFinite(contextWindow) || !Number.isFinite(maxOutput))) {
            const fallback = getCapabilitiesForModel(providerId, modelId, catalogProvider);
            if (!Number.isFinite(contextWindow)) contextWindow = fallback.contextWindow;
            if (!Number.isFinite(maxOutput)) maxOutput = fallback.maxOutput;
          }
          if (Number.isFinite(contextWindow)) model.context_length = contextWindow;
          if (Number.isFinite(maxOutput)) model.max_completion_tokens = maxOutput;
          model.top_provider = tokenLimits(model);
          // Selectable reasoning levels (the set the dashboard picker shows) so clients
          // can build their effort selector from the gateway instead of keeping a
          // per-model table. Omitted when the model has no reasoning.
          const thinkingLevels = providerId === "ollama"
            ? liveThinkingById.get(modelId)?.values.filter(level => typeof level === "string")
            : getThinkingLevels(providerId, modelId);
          if (Array.isArray(thinkingLevels) && thinkingLevels.length > 0) model.thinking_levels = thinkingLevels;
        }
        // The live catalog's own metadata rides along with the entry: the other
        // ids the upstream accepts for this model, its list prices and the
        // effort values it serves. `thinking_levels` above stays the gateway's
        // selector contract — it keeps the "none" level that means "send no
        // effort", which the upstream set does not always declare — so the
        // upstream set is published under its own name instead of replacing it.
        const liveEntry = liveEntriesById.get(modelId);
        if (liveEntry) {
          if (liveEntry.aliases?.length) model.aliases = liveEntry.aliases;
          if (liveEntry.pricing) model.pricing = liveEntry.pricing;
          if (liveEntry.reasoningEfforts?.length) model.reasoning_efforts = liveEntry.reasoningEfforts;
          if (liveEntry.defaultReasoningEffort) model.default_reasoning_effort = liveEntry.defaultReasoningEffort;
        }
        models.push(model);
      }

      // Web search/fetch — provider IS the model, expose as {alias}/search and/or {alias}/fetch with explicit kind
      const providerInfo = AI_PROVIDERS[providerId];
      if (providerKindFilter.includes("webSearch") && (providerInfo?.searchConfig || providerInfo?.searchViaChat)) {
        models.push({
          id: `${outputAlias}/search`,
          object: "model",
          kind: "webSearch",
          owned_by: outputAlias,
        });
      }
      if (providerKindFilter.includes("webFetch") && providerInfo?.fetchConfig) {
        models.push({
          id: `${outputAlias}/fetch`,
          object: "model",
          kind: "webFetch",
          owned_by: outputAlias,
        });
      }
    }
  }

  const dedupedModels = [];
  const seenModelIds = new Set();
  for (const model of models) {
    if (!model?.id || seenModelIds.has(model.id)) continue;
    seenModelIds.add(model.id);
    dedupedModels.push(model);
  }

  return dedupedModels;
}

/**
 * Handle CORS preflight
 */
export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

/**
 * GET /v1/models - OpenAI compatible models list (LLM/chat models only by default).
 * For other capabilities use /v1/models/{kind} (image, tts, stt, embedding, image-to-text, web).
 */
export async function GET(request) {
  try {
    // Detect cross-instance recursive /models fetch (another 9router fetching our /models)
    const skipDynamicFetch = request?.headers?.get(INTERNAL_MODELS_FETCH_HEADER) === "1";
    const data = await filterModelsListForKey(
      await getKeyAccessContext(request),
      await buildModelsList([LLM_KIND], { skipDynamicFetch })
    );
    return Response.json({ object: "list", data }, {
      headers: { "Access-Control-Allow-Origin": "*" },
    });
  } catch (error) {
    console.log("Error fetching models:", error);
    return Response.json(
      { error: { message: error.message, type: "server_error" } },
      { status: 500 }
    );
  }
}
