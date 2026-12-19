import { MUSE_CLI_CONFIG } from "../config/runtimeConfig.js";
import { getModelsByProviderId } from "../config/providerModels.js";
import { normalizeMuseCatalogModels } from "./museCli.js";
import { ensureMuseCliHost } from "./museCliHost.js";

class MuseCatalogTimeoutError extends Error {
  constructor(timeoutMs) {
    super(`model/list timed out after ${timeoutMs} ms`);
    this.name = "MuseCatalogTimeoutError";
  }
}

// `client.listModels()` accepts no AbortSignal, so bound it with catalogTimeoutMs.
// On timeout (or host death), close the host so a wedged `muse serve` child is
// terminated and the next call spawns a fresh host instead of hanging forever.
async function querySharedCatalog(host) {
  const timeoutMs = MUSE_CLI_CONFIG.catalogTimeoutMs;
  let timer = null;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new MuseCatalogTimeoutError(timeoutMs)), timeoutMs);
      timer.unref?.();
    });
    return await Promise.race([host.client.listModels(), timeout]);
  } catch (error) {
    if (error instanceof MuseCatalogTimeoutError || error?.name === "MuseHostDiedError") {
      void host.close();
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Query the shared local Muse Code CLI host (`model/list`) under the same
 * restrictive flags and empty temp workspace as turns — no extra `muse serve`
 * process and no turn (zero subscription tokens).
 */
export async function listMuseCliModels() {
  try {
    const host = await ensureMuseCliHost();
    const result = await querySharedCatalog(host);
    const models = normalizeMuseCatalogModels(result?.models);
    return models.length > 0
      ? { models }
      : { models: [], error: "Muse Code CLI returned an empty model catalog" };
  } catch (error) {
    return { models: [], error: `muse-cli: ${error?.message || String(error)}` };
  }
}

/** Live SDK catalog for `muse-cli` connections, falling back to the static `muse` list. */
export async function resolveMuseCliModels() {
  const result = await listMuseCliModels();
  return result.models.length > 0 ? result.models : getModelsByProviderId("muse");
}

/** Zero-token connection test for `muse-cli` connections. */
export async function probeMuseCli() {
  const result = await listMuseCliModels();
  if (result.models.length > 0) return { valid: true, error: null };
  return { valid: false, error: result.error || "Muse Code CLI unavailable" };
}
