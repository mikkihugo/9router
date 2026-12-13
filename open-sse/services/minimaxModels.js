import { createHash } from "node:crypto";
import minimaxProvider from "../providers/registry/minimax.js";
import { FORMATS } from "../translator/formats.js";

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
    // An empty successful list is an answer: it replaces the cached list so a
    // removed model stops being offered and routed.
    return data.filter((m) => typeof m?.id === "string" && m.id.trim());
  } catch {
    return null;
  }
}

export async function resolveMiniMaxModels(connection, fetchImpl = fetch) {
  const key = connection?.apiKey;
  if (!key) return null;
  const fingerprint = createHash("sha256").update(key).digest("hex");
  const previous = cache.get(fingerprint);
  if (previous?.pending) return previous.pending;
  if (previous?.expiresAt > Date.now()) return previous.result;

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
    // Which wire formats advertise each model: chatCore routes a model that has
    // no registry entry to an endpoint that lists it.
    const formatsById = new Map();
    for (const [format, models] of [[FORMATS.OPENAI, lists.openai], [FORMATS.CLAUDE, lists.anthropic]]) {
      for (const model of models ?? []) {
        names.set(model.id, model.display_name || names.get(model.id) || model.id);
        const formats = formatsById.get(model.id) ?? new Set();
        formats.add(format);
        formatsById.set(model.id, formats);
      }
    }

    // Keep statically declared service models and provide an offline fallback.
    // The existing catalog layer fills context and output metadata.
    const byId = new Map(minimaxProvider.models.map((model) => [model.id, model]));
    for (const [id, name] of names) {
      const existing = byId.get(id);
      byId.set(id, { ...existing, id, name: name === id ? existing?.name || id : name });
    }
    const result = lists.openai || lists.anthropic ? { models: [...byId.values()], formatsById } : null;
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
