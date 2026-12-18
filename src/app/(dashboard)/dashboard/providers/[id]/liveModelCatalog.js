// Live per-connection model catalogs for the provider page.
//
// A provider in LIVE_MODEL_CATALOG_PROVIDERS renders the catalog resolved from
// GET /api/providers/<connectionId>/models when one arrives. A failed or empty
// fetch leaves the curated registry rows in place, so the page always shows a
// list.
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

// Providers whose page shows only the live catalog: the account's model allowlist
// decides what is usable, so the curated rows never stand in for it, and an
// empty or failed catalog renders as an empty list with its warning.
export const LIVE_ONLY_MODEL_CATALOG_PROVIDERS = new Set(["ollama"]);

export function rendersOnlyLiveModelCatalog(providerId) {
  return LIVE_ONLY_MODEL_CATALOG_PROVIDERS.has(providerId);
}

export function usesLiveModelCatalog(providerId) {
  return LIVE_MODEL_CATALOG_PROVIDERS.has(providerId);
}

// The rows the page renders: the live catalog when one arrived, the curated
// rows otherwise.
export function selectModelRows({ providerId, liveModels, curatedRows }) {
  if (rendersOnlyLiveModelCatalog(providerId)) return Array.isArray(liveModels) ? liveModels : [];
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
