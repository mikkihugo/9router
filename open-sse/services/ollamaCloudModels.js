import ollama from '../providers/registry/ollama.js';

// The public Cloud catalog is shared across connections; do not cache credentials.
const BASE = 'https://ollama.com';
const TTL_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 10_000;
const CONCURRENCY = 4;
const STATIC_MODELS = new Map(ollama.models.map(model => [model.id, model]));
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

export function clearOllamaCloudModelsCache() { cached = null; }

export async function resolveOllamaCloudModels(_connection = {}, options = {}) {
  if (!options.forceRefresh && cached?.expiresAt > Date.now()) return { models: cached.models };
  if (pending) return pending;
  pending = fetchOllamaCloudModels(options);
  try {
    return await pending;
  } finally {
    pending = null;
  }
}

async function fetchOllamaCloudModels(options) {
  const fetcher = options.fetch || fetch;
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const request = async (path, init = {}) => {
    const response = await fetcher(`${BASE}${path}`, {
      ...init, cache: 'no-store', signal,
    });
    if (!response.ok) throw new Error(`Ollama Cloud catalog HTTP ${response.status}`);
    return response.json();
  };
  let tags;
  try { tags = await request('/api/tags'); } catch { return null; }
  if (!Array.isArray(tags?.models)) return null;
  const seen = new Set();
  const raw = tags.models.filter(m => {
    const id = normalizeOllamaCloudModelId(m?.name || m?.model);
    if (typeof id !== 'string' || !id.trim() || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  const models = new Array(raw.length);
  let next = 0;
  async function worker() {
    while (next < raw.length) {
      const index = next++;
      const tag = raw[index];
      const id = normalizeOllamaCloudModelId(tag.name || tag.model);
      let detail = {};
      if (!signal.aborted) {
        try {
          detail = await request('/api/show', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: id }) });
        } catch { /* The tag remains usable without optional details. */ }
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
  await Promise.all(Array.from({length: Math.min(CONCURRENCY, raw.length)}, worker));
  if (!models.length) return null;
  cached = { models, expiresAt: Date.now() + TTL_MS };
  return { models };
}
