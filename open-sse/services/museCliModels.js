import { MUSE_CLI_CONFIG } from "../config/runtimeConfig.js";
import { getModelsByProviderId } from "../config/providerModels.js";
import { loadMuseSdk, normalizeMuseCatalogModels } from "./museCli.js";

const CLIENT_INFO = Object.freeze({ name: "ninerouter", version: "1.0.0" });

/**
 * Query the local Muse Code CLI catalog over MSP (`model/list`).
 * A query, never a turn: spends zero subscription tokens and stores no key.
 */
export async function listMuseCliModels({ spawnClient } = {}) {
  try {
    const open = spawnClient || (async () => {
      const { MuseClient } = await loadMuseSdk();
      return MuseClient.spawn({
        ...(MUSE_CLI_CONFIG.binary ? { museBin: MUSE_CLI_CONFIG.binary } : {}),
        // SDK defaults args to [] (interactive TUI); a read-only probe must serve MSP.
        args: ["serve", "--no-session-log", "--disable-request-user-input"],
        clientInfo: { ...CLIENT_INFO },
        signal: AbortSignal.timeout(MUSE_CLI_CONFIG.catalogTimeoutMs),
      });
    });
    const client = await open();
    try {
      const result = await client.listModels();
      const models = normalizeMuseCatalogModels(result?.models);
      return models.length > 0
        ? { models }
        : { models: [], error: "Muse Code CLI returned an empty model catalog" };
    } finally {
      try {
        await client.close?.();
      } catch {
        // Closing a read-only probe host is best-effort.
      }
    }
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
