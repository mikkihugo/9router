import { MUSE_CLI_CONFIG } from "../config/runtimeConfig.js";
import { normalizeMuseCatalogModels } from "./museCli.js";
import { ensureMuseCliHost } from "./museCliHost.js";
import { FAILURE_COOLDOWN_MS } from "./museModels.js";

// Same cache posture as museModels.js / keyedOpenAiModels.js: a successful
// listing is cached briefly, and a failed listing is remembered for
// FAILURE_COOLDOWN_MS so a signed-out or wedged CLI costs one bounded spawn per
// minute instead of one per /v1/models request.
const CACHE_TTL_MS = 5 * 60 * 1000;
let catalogCacheEntry = null;

export function clearMuseCliModelCache() {
  catalogCacheEntry = null;
}

class MuseCatalogTimeoutError extends Error {
  constructor(timeoutMs) {
    super(`model/list timed out after ${timeoutMs} ms`);
    this.name = "MuseCatalogTimeoutError";
  }
}

// `client.listModels()` accepts no AbortSignal, so bound it with catalogTimeoutMs
// and the caller's signal. A caller abort neither closes the shared host nor
// cools down the catalog; a catalog timeout (or host death) closes the wedged host.
async function querySharedCatalog(host, signal) {
  const timeoutMs = MUSE_CLI_CONFIG.catalogTimeoutMs;
  let timer = null;
  let onAbort = null;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new MuseCatalogTimeoutError(timeoutMs)), timeoutMs);
      timer.unref?.();
    });
    const aborted = new Promise((_, reject) => {
      if (!signal) return;
      onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("Catalog query aborted"));
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    return await Promise.race([host.client.listModels(), timeout, aborted]);
  } catch (error) {
    if (error instanceof MuseCatalogTimeoutError || error?.name === "MuseHostDiedError") {
      void host.close();
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function rememberCatalog(entry, ttlMs) {
  catalogCacheEntry = { ...entry, expiresAt: Date.now() + ttlMs };
}

/**
 * Query the shared local Muse Code CLI host (`model/list`) under the same
 * restrictive flags and empty temp workspace as turns — no extra `muse serve`
 * process and no turn (zero subscription tokens). Returns `{ models, warning? }`
 * like `resolveMuseModels`; callers apply the static `muse` catalog fallback.
 */
export async function resolveMuseCliModels({ forceRefresh = false, signal } = {}) {
  if (!forceRefresh && catalogCacheEntry && catalogCacheEntry.expiresAt > Date.now()) {
    return catalogCacheEntry.warning
      ? { models: [], warning: catalogCacheEntry.warning }
      : { models: catalogCacheEntry.models };
  }

  try {
    const host = await ensureMuseCliHost();
    const result = await querySharedCatalog(host, signal);
    const models = normalizeMuseCatalogModels(result?.models);
    if (models.length > 0) {
      rememberCatalog({ models }, CACHE_TTL_MS);
      return { models };
    }
    const warning = "Muse Code CLI returned an empty model catalog";
    rememberCatalog({ models: [], warning }, FAILURE_COOLDOWN_MS);
    return { models: [], warning };
  } catch (error) {
    const warning = `muse-cli: ${error?.message || String(error)}`;
    if (!signal?.aborted) rememberCatalog({ models: [], warning }, FAILURE_COOLDOWN_MS);
    return { models: [], warning };
  }
}

/** Zero-token connection test for `muse-cli` connections (bypasses the listing cache). */
export async function probeMuseCli() {
  const result = await resolveMuseCliModels({ forceRefresh: true });
  if (result.models.length > 0) return { valid: true, error: null };
  return { valid: false, error: result.warning || "Muse Code CLI unavailable" };
}
