import { getModelsByProviderId } from "../config/providerModels.js";
import { normalizeMuseCatalogModels } from "./museCli.js";
import { ensureMuseCliHost } from "./museCliHost.js";

/**
 * Query the shared local Muse Code CLI host (`model/list`) under the same
 * restrictive flags and empty temp workspace as turns — no extra `muse serve`
 * process and no turn (zero subscription tokens).
 */
export async function listMuseCliModels() {
  try {
    const host = await ensureMuseCliHost();
    try {
      const result = await host.client.listModels();
      const models = normalizeMuseCatalogModels(result?.models);
      return models.length > 0
        ? { models }
        : { models: [], error: "Muse Code CLI returned an empty model catalog" };
    } catch (error) {
      if (error?.name === "MuseHostDiedError") host.invalidate();
      throw error;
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
