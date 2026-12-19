import ollama from '../providers/registry/ollama.js';
import { parseSuffix, stripThinkingSuffix } from '../translator/concerns/thinkingUnified.js';

// OLLAMA CLOUD side (upstream provider): the gateway is the CLIENT here. It reads
// ollama.com /api/tags and /api/show to learn each Cloud model and its context length
// (model_info["<architecture>.context_length"]). The opposite direction, the gateway
// answering Ollama clients as a server, lives in ollamaServer.js / ollamaModelInfo.js.
// Role map: top of open-sse/services/ollamaServer.js.
// The public Cloud catalog is shared across connections; do not cache credentials.
const BASE = 'https://ollama.com';
const TTL_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 10_000;
const RETRY_DELAY_MS = 5_000;
const CONCURRENCY = 4;
// Keyed by canonical id: upstream's static list carries `:cloud` tags that live ids never have.
const STATIC_MODELS = new Map(ollama.models.map(model => [normalizeOllamaCloudModelId(model.id), model]));
let cached = null;
let pending = null;

function catalogKind(types) {
  if (types.has('completion')) return types.has('vision') ? 'imageToText' : 'llm';
  if (types.has('embedding')) return 'embedding';
  if (types.has('decision')) return 'decision';
  if (types.has('search')) return 'webSearch';
  return null;
}

export function normalizeOllamaCloudModelId(id) {
  if (typeof id !== 'string') return id;
  const suffix = id.match(/\([^()]+\)\s*$/)?.[0] || '';
  const baseId = id.slice(0, id.length - suffix.length).trimEnd();
  // Ollama publishes this local alias for the hosted, size-tagged Gemma model.
  if (baseId === 'gemma4:cloud') return `gemma4:31b${suffix}`;
  if (baseId.endsWith(':cloud')) return `${baseId.slice(0, -':cloud'.length)}${suffix}`;
  return id;
}

export function ollamaCloudAccountModelId(id, accountPrefix) {
  if (typeof id !== 'string') return id;
  const prefix = ['ollama', accountPrefix].find(alias => alias && id.startsWith(`${alias}/`));
  const model = prefix ? id.slice(prefix.length + 1) : id;
  const { override } = parseSuffix(model);
  return normalizeOllamaCloudModelId(override ? stripThinkingSuffix(model) : model);
}

export function clearOllamaCloudModelsCache() {
  cached = null;
  pending = null;
}

export async function resolveOllamaCloudModels(_connection = {}, options = {}) {
  const now = Date.now();
  const snapshot = !options.forceRefresh && cached?.expiresAt > now ? cached : null;
  if (snapshot) {
    if (!pending && snapshot.retry.length && snapshot.retryAt <= now) {
      void loadCatalog(options, snapshot).catch(() => {
        if (cached === snapshot) cached = { ...snapshot, retryAt: Date.now() + RETRY_DELAY_MS };
      });
    }
    return { models: snapshot.models };
  }
  return pending || loadCatalog(options, null);
}

function loadCatalog(options, snapshot) {
  const load = fetchOllamaCloudModels(options, snapshot).then(result => {
    if (pending === load && result) cached = result;
    return result ? { models: result.models } : null;
  }).finally(() => {
    if (pending === load) pending = null;
  });
  pending = load;
  return load;
}

async function fetchOllamaCloudModels(options, snapshot) {
  const fetcher = options.fetch || fetch;
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const request = async (path, init = {}) => {
    const response = await fetcher(`${BASE}${path}`, {
      ...init, cache: 'no-store', signal,
    });
    if (!response.ok) throw new Error(`Ollama Cloud catalog HTTP ${response.status}`);
    return response.json();
  };
  let raw = snapshot?.tags;
  if (!raw) {
    let tags;
    try { tags = await request('/api/tags'); } catch { return null; }
    if (!Array.isArray(tags?.models)) return null;
    const seen = new Set();
    raw = tags.models.filter(m => {
      const id = normalizeOllamaCloudModelId(m?.name || m?.model);
      if (typeof id !== 'string' || !id.trim() || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  }
  if (!raw.length) return null;
  const models = snapshot ? [...snapshot.models] : new Array(raw.length);
  // Keep the successful rows and retry only incomplete details while tags are fresh.
  const targets = snapshot?.retry || raw.map((_, index) => index);
  const retry = [];
  let next = 0;
  async function worker() {
    while (next < targets.length) {
      const index = targets[next++];
      const tag = raw[index];
      const id = normalizeOllamaCloudModelId(tag.name || tag.model);
      let detail;
      if (!signal.aborted) {
        try {
          detail = await request('/api/show', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: id }) });
        } catch { /* The tag remains usable without optional details. */ }
      }
      if (!detail || typeof detail !== 'object' || Array.isArray(detail)) {
        retry.push(index);
        if (snapshot) continue;
      }
      const tagsTypes = new Set(Array.isArray(tag.capabilities) ? tag.capabilities : []);
      const detailTypes = new Set(Array.isArray(detail?.capabilities) ? detail.capabilities : []);
      const types = detailTypes.size ? detailTypes : tagsTypes;
      const caps = {};
      if (types.has('vision')) caps.vision = true;
      if (types.has('tools')) caps.tools = true;
      if (types.has('thinking')) caps.reasoning = true;
      const info = detail?.model_info;
      const architecture = info?.['general.architecture'];
      const context = typeof architecture === 'string' ? info?.[`${architecture}.context_length`] : undefined;
      if (Number.isFinite(context) && context > 0) caps.contextWindow = context;
      const liveKind = catalogKind(detailTypes) || catalogKind(tagsTypes);
      const fallback = liveKind ? null : STATIC_MODELS.get(id);
      const kind = liveKind || (fallback ? fallback.kind || fallback.type || 'llm' : 'unknown');
      const thinking = detail?.thinking;
      const validThinking = thinking && Array.isArray(thinking.values) && thinking.values.every(v => typeof v === 'string' || typeof v === 'boolean') && (thinking.default === undefined || typeof thinking.default === 'string' || typeof thinking.default === 'boolean') ? { values: thinking.values, ...(thinking.default !== undefined ? { default: thinking.default } : {}) } : undefined;
      models[index] = { id, name: fallback?.name || id, kind, capabilities: caps, ...(validThinking ? {thinking: validThinking} : {}), ...(caps.contextWindow ? {contextLength: caps.contextWindow} : {}), isVL: !!caps.vision, isReasoning: !!caps.reasoning };
    }
  }
  await Promise.all(Array.from({length: Math.min(CONCURRENCY, targets.length)}, worker));
  const now = Date.now();
  return {
    models,
    tags: raw,
    retry,
    expiresAt: snapshot?.expiresAt ?? now + TTL_MS,
    retryAt: snapshot && retry.length ? now + RETRY_DELAY_MS : now,
  };
}
