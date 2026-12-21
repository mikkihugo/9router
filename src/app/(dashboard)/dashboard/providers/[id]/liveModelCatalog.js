// Live per-connection model catalogs for the provider page.
//
// A provider in LIVE_MODEL_CATALOG_PROVIDERS renders the catalog resolved from
// GET /api/providers/<connectionId>/models. Failed or empty catalogs fall back to
// curated rows, except Ollama where the live catalog remains authoritative.
//
// The page imports this module, so the decision (which providers use the live
// catalog, what the page renders, what a failure means) is testable on its own
// instead of only through the API route.

export const LIVE_MODEL_CATALOG_PROVIDERS = new Set([
  "cursor",
  "zed",
  "claude",
  "commandcode",
  "antigravity",
  "xai",
  "ollama",
]);

// Providers whose live-catalog failure is surfaced to the user. The others
// fall back to the curated rows silently, as they always did.
export const LIVE_CATALOG_WARNING_PROVIDERS = new Set(["zed", "xai", "ollama"]);

// What a failure means per provider: the catalog answered nothing, or the
// catalog could not be reached at all.
export const LIVE_CATALOG_FAILURE_MESSAGES = {
  zed: {
    empty: "Zed returned no live models.",
    unreachable: "Failed to reach the Zed model catalog.",
  },
  xai: {
    empty: "xAI returned no live models.",
    unreachable: "Failed to reach the xAI model catalog.",
  },
  ollama: {
    empty: "Ollama returned no live models.",
    unreachable: "Failed to reach the Ollama model catalog.",
  },
};

export function usesLiveModelCatalog(providerId) {
  return LIVE_MODEL_CATALOG_PROVIDERS.has(providerId);
}

// Render live rows when available. Ollama is live-only; all other listed
// providers keep curated rows as the offline fallback.
export function selectModelRows({ providerId, liveModels, curatedRows }) {
  if (providerId === "ollama" && Array.isArray(liveModels)) return liveModels;
  if (usesLiveModelCatalog(providerId) && Array.isArray(liveModels) && liveModels.length > 0) {
    return liveModels;
  }
  return curatedRows;
}

// Resolve the live catalog of one connection. Never throws: a failure is a
// warning, so the caller falls back to the curated rows.
export async function loadLiveCatalog({ providerId, connectionId, fetchImpl = fetch }) {
  const failure = LIVE_CATALOG_FAILURE_MESSAGES[providerId] || {};
  try {
    const response = await fetchImpl(`/api/providers/${connectionId}/models`, { cache: "no-store" });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      return {
        models: [],
        warning: data?.warning || data?.error || failure.empty || "Failed to reach the model catalog.",
      };
    }
    if (Array.isArray(data?.models) && data.models.length > 0) {
      return { models: data.models, warning: data?.warning || null };
    }
    return {
      models: [],
      warning: data?.warning || data?.error || failure.empty || "The provider returned no live models.",
    };
  } catch {
    return { models: [], warning: failure.unreachable || "Failed to reach the model catalog." };
  }
}
