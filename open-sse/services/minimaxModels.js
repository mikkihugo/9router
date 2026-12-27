import { createHash } from "node:crypto";
import minimaxProvider from "../providers/registry/minimax.js";

const TTL_MS = 10 * 60 * 1000;
const MAX_ACCOUNTS = 128;
const cache = new Map();

async function fetchModels(url, headers, fetchImpl) {
  try {
    const response = await fetchImpl(url, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return null;
    const { data } = await response.json();
    if (!Array.isArray(data)) return null;
    const models = data.filter((m) => typeof m?.id === "string" && m.id.trim());
    return data.length && !models.length ? null : models;
  } catch {
    return null;
  }
}

export async function resolveMiniMaxModels(connection, fetchImpl = fetch, forceRefresh = false) {
  const key = connection?.apiKey;
  if (!key) return null;
  const fingerprint = createHash("sha256").update(key).digest("hex");
  const previous = cache.get(fingerprint);
  if (previous?.pending) return previous.pending;
  if (!forceRefresh && previous?.expiresAt > Date.now()) return previous.result;

  const pending = (async () => {
    const [openai, anthropic] = await Promise.all([
      fetchModels("https://api.minimax.io/v1/models", { Authorization: `Bearer ${key}` }, fetchImpl),
      fetchModels("https://api.minimax.io/anthropic/v1/models", {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
      }, fetchImpl),
    ]);
    const lists = {
      openai: openai ?? previous?.lists?.openai,
      anthropic: anthropic ?? previous?.lists?.anthropic,
    };
    const names = new Map();
    for (const model of [...(lists.openai ?? []), ...(lists.anthropic ?? [])]) {
      names.set(model.id, model.display_name || names.get(model.id) || model.id);
    }

    // Registry rows can enrich live IDs but must not add models the account did not list.
    const knownById = new Map(minimaxProvider.models.map((model) => [model.id, model]));
    const byId = new Map();
    for (const [id, name] of names) {
      const existing = knownById.get(id);
      byId.set(id, { ...existing, id, name: name === id ? existing?.name || id : name });
    }
    const complete = openai !== null && anthropic !== null;
    const result = lists.openai || lists.anthropic
      ? { models: [...byId.values()], ...(complete ? {} : { warning: "MiniMax model discovery was incomplete." }) }
      : null;
    cache.set(fingerprint, {
      result,
      lists,
      expiresAt: Date.now() + (openai && anthropic ? TTL_MS : 30_000),
    });
    return result;
  })();
  if (cache.size >= MAX_ACCOUNTS && !previous) cache.delete(cache.keys().next().value);
  cache.set(fingerprint, { pending });
  return pending;
}
