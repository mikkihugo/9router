import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ connection: {}, disabled: {}, custom: [], aliases: {}, models: [], combos: [], real: false }));
vi.mock('@/lib/localDb', () => ({ getProviderConnections: async () => [state.connection], getCombos: async () => state.combos, getCustomModels: async () => state.custom, getModelAliases: async () => state.aliases }));
vi.mock('@/shared/constants/providers', async (importOriginal) => ({ ...(await importOriginal()), FREE_PROVIDERS: {} }));
vi.mock('@/models', () => ({ getProviderConnectionById: async () => state.connection }));
vi.mock('@/lib/disabledModelsDb', () => ({ getDisabledModels: async () => state.disabled }));
vi.mock('open-sse/services/ollamaCloudModels.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    resolveOllamaCloudModels: vi.fn((...args) => state.real ? actual.resolveOllamaCloudModels(...args) : Promise.resolve({models: state.models})),
  };
});
import { GET as getProviderModels } from '@/app/api/providers/[id]/models/route.js';
import { buildModelsList, GET as getModels } from '@/app/api/v1/models/route.js';
import { GET as getModelInfo } from '@/app/api/v1/models/info/route.js';
import { resolveOllamaCloudModels, clearOllamaCloudModelsCache } from 'open-sse/services/ollamaCloudModels.js';

describe('Ollama Cloud model listing', () => {
  beforeEach(() => {
    state.connection = { id: 'one', provider: 'ollama', isActive: true, providerSpecificData: { enabledModels: ['ollama/foo:cloud', 'ollama/clef:cloud'] } };
    state.combos = []; state.disabled = {}; state.custom = []; state.aliases = {}; state.real = false;
    clearOllamaCloudModelsCache();
    vi.unstubAllGlobals();
    state.models = [
      { id: 'foo', kind: 'llm', capabilities: {contextWindow: 123}, thinking: { values: ['low','high'], default: 'high' } },
      { id: 'clef', kind: 'decision', capabilities: {} },
      { id: 'other', kind: 'llm', capabilities: {} },
    ];
    vi.mocked(resolveOllamaCloudModels).mockClear();
  });
  it('enriches allowlisted canonical IDs and derives named thinking levels', async () => {
    state.models[0].thinking.values.unshift(false, true);
    const result = await buildModelsList(['llm']);
    const foo = result.find(m => m.id === 'ollama/foo');
    expect(foo?.context_length).toBe(123);
    expect(foo?.thinking_levels).toEqual(['low','high']);
    expect(result.some(m => m.id === 'ollama/other' || m.id === 'ollama/clef')).toBe(false);
  });
  it('uses the exact live Cloud window for nested combo seats', async () => {
    state.combos = [
      { name: 'inner', models: ['ollama/foo:cloud(high)'] },
      { name: 'outer', models: ['inner'] },
    ];
    const models = await buildModelsList(['llm']);
    expect(models.find(m => m.id === 'outer')?.context_length).toBe(123);
    state.models[0].capabilities = {};
    expect((await buildModelsList(['llm'])).find(m => m.id === 'outer')?.context_length).toBeUndefined();
  });
  it('routes decision to systemone', async () => {
    expect((await buildModelsList(['systemone'])).some(m => m.id === 'ollama/clef')).toBe(true);
  });
  it('uses the same live metadata for individual model info', async () => {
    const response = await getModelInfo(new Request('http://localhost/v1/models/info?id=ollama/foo:cloud'));
    expect(await response.json()).toMatchObject({
      id: 'ollama/foo',
      kind: 'llm',
      contextWindow: 123,
      thinking: { values: ['low','high'], default: 'high' },
    });
  });
  it('resolves known Cloud aliases through static model info when tags are down', async () => {
    state.real = true;
    const fetchCatalog = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetchCatalog);
    const lookup = (model) => getModelInfo(new Request(`http://localhost/v1/models/info?id=ollama/${model}`));
    try {
      const canonical = await lookup('qwen3.5');
      const alias = await lookup('qwen3.5:cloud');
      const missing = await lookup('deepseek-v4-pro');
      const dated = await lookup('glm-5');
      const tagged = await lookup('deepseek-v4.1-flash:cloud');
      const taggedCanonical = await lookup('deepseek-v4.1-flash');
      expect(canonical.status).toBe(200);
      expect(dated.status).toBe(200);
      expect(tagged.status).toBe(200);
      expect(await tagged.json()).toEqual(await taggedCanonical.json());
      expect(missing.status).toBe(404);
      expect(fetchCatalog.mock.calls.map(([url]) => url)).toEqual(Array(6).fill('https://ollama.com/api/tags'));
      expect(alias.status).toBe(200);
      expect(await alias.json()).toEqual(await canonical.json());
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('normalizes disabled model IDs', async () => {
    state.disabled = { ollama: ['foo:cloud'] };
    expect((await buildModelsList(['llm'])).some(m => m.id === 'ollama/foo')).toBe(false);
  });
  it('skips dynamic fetch on request', async () => {
    await buildModelsList(['llm'], {skipDynamicFetch: true});
    expect(resolveOllamaCloudModels).not.toHaveBeenCalled();
  });
  it('does not expose cloud embeddings', async () => {
    state.connection.providerSpecificData.enabledModels = [];
    state.models.push({id:'embed',kind:'embedding',capabilities:{}});
    expect((await buildModelsList(['embedding'])).some(m => m.id === 'ollama/embed')).toBe(false);
  });
  it('deduplicates custom and aliased IDs without widening the allowlist', async () => {
    state.custom = [{id:'foo:cloud',providerAlias:'ollama'}, {id:'other',providerAlias:'ollama'}];
    state.aliases = { first:'ollama/foo:cloud', second:'ollama/other' };
    const models = await buildModelsList(['llm']);
    expect(models.filter(m => m.id === 'ollama/foo')).toHaveLength(1);
    expect(models.some(m => m.id === 'ollama/other')).toBe(false);
  });
  it('filters and enriches provider picker, preserving boolean thinking', async () => {
    state.models[0].kind = 'imageToText';
    state.models[0].thinking = {values:[true,false], default:false};
    const response = await getProviderModels(null, {params: Promise.resolve({id:'one'})});
    const data = await response.json();
    expect(data.models.map(m => m.id)).toEqual(['foo','clef']);
    expect(data.models.map(m => m.kind)).toEqual(['llm','systemone']);
    expect(data.models[0].thinking).toEqual({values:[true,false], default:false});
    expect(data.models[0].thinking_levels).toBeUndefined();
  });

  it('uses the real resolver through the route with fake Cloud responses', async () => {
    state.real = true;
    const calls = [];
    vi.stubGlobal('fetch', async (url, options) => {
      calls.push([String(url), options?.method || 'GET']);
      if (String(url).endsWith('/api/tags')) return Response.json({models:[{name:'foo:cloud',capabilities:['completion','thinking']}]});
      if (String(url).endsWith('/api/show')) return Response.json({
        model_info: {'general.architecture':'gptoss','gptoss.context_length':131072},
        thinking: {values:['low','high'],default:'high'},
      });
      throw new Error('unexpected network request');
    });
    try {
      const model = (await buildModelsList(['llm'])).find(m => m.id === 'ollama/foo');
      expect(model?.context_length).toBe(131072);
      expect(model?.thinking_levels).toEqual(['low','high']);
      expect(calls).toEqual([['https://ollama.com/api/tags','GET'],['https://ollama.com/api/show','POST']]);
    } finally { vi.unstubAllGlobals(); clearOllamaCloudModelsCache(); }
  });
  it('keeps verified chat models when tags respond but show is unavailable', async () => {
    state.real = true;
    state.connection.providerSpecificData.enabledModels = [];
    vi.stubGlobal('fetch', async url => {
      if (String(url).endsWith('/api/tags')) return Response.json({ models: [
        { name: 'qwen3.5' },
        { name: 'unfamiliar-vision' },
        { name: 'gpt-oss:20b', capabilities: ['embedding'] },
        { name: 'glm-5.3', capabilities: ['search'] },
        { name: 'gpt-oss:120b', capabilities: ['completion', 'tools'] },
      ] });
      if (String(url).endsWith('/api/show')) return new Response(null, { status: 503 });
      throw new Error('unexpected network request');
    });
    try {
      const result = await getModels(new Request('http://localhost/v1/models'));
      expect(result.status).toBe(200);
      const { data } = await result.json();
      expect(data.map(row => row.id)).toEqual(['ollama/qwen3.5', 'ollama/gpt-oss:120b']);
      expect(data[0].context_length).toBeUndefined();
      expect(data[1].capabilities).toMatchObject({ tools: true });
      const info = await getModelInfo(new Request('http://localhost/v1/models/info?id=ollama/qwen3.5:cloud'));
      expect(info.status).toBe(200);
      expect(await info.json()).toMatchObject({ id: 'ollama/qwen3.5', kind: 'llm', name: 'Qwen3.5' });
      const picker = await getProviderModels(null, { params: Promise.resolve({ id: 'one' }) });
      expect((await picker.json()).models.map(row => row.id)).toEqual(['qwen3.5', 'gpt-oss:120b']);
      const catalog = await resolveOllamaCloudModels();
      expect(catalog.models.find(row => row.id === 'unfamiliar-vision')).toMatchObject({ kind: 'unknown', capabilities: {} });
      expect(catalog.models.find(row => row.id === 'gpt-oss:20b').kind).toBe('embedding');
      expect(catalog.models.find(row => row.id === 'glm-5.3').kind).toBe('webSearch');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('uses the same model identity as account routing in both listings', async () => {
    state.connection.providerSpecificData = {
      prefix: 'cloud-team',
      enabledModels: ['cloud-team/qwen3.5:cloud(low)', 'ollama/gpt-oss:120b(unknown)'],
    };
    state.models = [
      { id: 'qwen3.5', kind: 'llm', capabilities: { contextWindow: 123 } },
      { id: 'gemma4:4b', kind: 'llm' },
      { id: 'gpt-oss:120b', kind: 'llm' },
    ];
    const listed = await getModels(new Request('http://localhost/v1/models'));
    const picker = await getProviderModels(null, { params: Promise.resolve({ id: 'one' }) });
    expect((await listed.json()).data).toEqual([
      expect.objectContaining({ id: 'cloud-team/qwen3.5', context_length: 123 }),
    ]);
    expect((await picker.json()).models.map(model => model.id)).toEqual(['qwen3.5']);
    const { buildModelGroups } = await import('@/shared/utils/selectableModels.js');
    const connections = [state.connection];
    const groups = buildModelGroups({ connections, allConnections: connections, liveModels: { ollama: state.models } });
    expect(groups.ollama.models.map(model => model.id)).toEqual(['qwen3.5']);
  });

  it('recovers failed show details on later public listings without expiring the cache', async () => {
    state.real = true;
    state.connection.providerSpecificData.enabledModels = [];
    let recovered = false;
    const showCalls = [];
    vi.stubGlobal('fetch', async (url, options) => {
      if (String(url).endsWith('/api/tags')) return Response.json({ models: [
        { name: 'qwen3.5' },
        { name: 'unfamiliar-vision' },
        { name: 'gpt-oss:20b', capabilities: ['embedding'] },
        { name: 'gpt-oss:120b', capabilities: ['completion'] },
      ] });
      const { model } = JSON.parse(options.body);
      showCalls.push(model);
      if (model === 'qwen3.5' && !recovered) return new Response(null, { status: 503 });
      if (model === 'qwen3.5' || model === 'gpt-oss:120b') {
        return Response.json({ model_info: { 'general.architecture': 'hosted', 'hosted.context_length': 131072 } });
      }
      return Response.json({});
    });
    try {
      const list = async () => (await (await getModels(new Request('http://localhost/v1/models'))).json()).data;
      const before = await list();
      expect(before.map(model => model.id)).toEqual(['ollama/qwen3.5', 'ollama/gpt-oss:120b']);
      expect(before[0].context_length).toBeUndefined();
      expect(before[1].context_length).toBe(131072);

      recovered = true;
      showCalls.length = 0;
      expect(await list()).toEqual(before);
      const after = await vi.waitFor(async () => {
        const models = await list();
        expect(models.map(model => model.id)).toEqual(['ollama/qwen3.5', 'ollama/gpt-oss:120b']);
        expect(models.map(model => model.context_length)).toEqual([131072, 131072]);
        return models;
      });
      expect(showCalls).toEqual(['qwen3.5']);
      expect(await list()).toEqual(after);
      expect(showCalls).toEqual(['qwen3.5']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('serves concurrent warm listings during an unresolved show retry and publishes recovery', async () => {
    state.real = true;
    state.connection.providerSpecificData.enabledModels = [];
    state.combos = [{ name: 'gemma-combo', models: ['ollama/qwen3.5:cloud(high)'] }];
    const showCalls = [];
    let gemmaAttempts = 0;
    let releaseRetry;
    const retry = new Promise(resolve => { releaseRetry = resolve; });
    vi.stubGlobal('fetch', async (url, options) => {
      if (String(url).endsWith('/api/tags')) return Response.json({ models: [
        { name: 'qwen3.5' },
        { name: 'glm-5', capabilities: ['completion'] },
        { name: 'unfamiliar-vision' },
        { name: 'embedding-only', capabilities: ['embedding'] },
      ] });
      const { model } = JSON.parse(options.body);
      showCalls.push(model);
      if (model === 'qwen3.5') {
        if (++gemmaAttempts === 1) return new Response(null, { status: 503 });
        return retry;
      }
      return Response.json({});
    });
    try {
      const list = async () => {
        const response = await getModels(new Request('http://localhost/v1/models'));
        expect(response.status).toBe(200);
        const { data } = await response.json();
        expect(data.map(model => model.id)).toEqual([
          'gemma-combo', 'ollama/qwen3.5', 'ollama/glm-5',
        ]);
        return data.map(model => model.context_length);
      };
      expect(await list()).toEqual([undefined, undefined, undefined]);
      showCalls.length = 0;
      const warm = [list(), list()];
      const completed = vi.fn();
      const completion = Promise.all(warm).then(completed);
      try {
        await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce(), { timeout: 500 });
        expect(completed).toHaveBeenCalledWith([
          [undefined, undefined, undefined], [undefined, undefined, undefined],
        ]);
        expect(showCalls).toEqual(['qwen3.5']);
      } finally {
        releaseRetry(Response.json({ model_info: { 'general.architecture': 'hosted', 'hosted.context_length': 131072 } }));
        await completion;
      }
      await vi.waitFor(async () => expect(await list()).toEqual([131072, 131072, undefined]));
      expect(showCalls).toEqual(['qwen3.5']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('exposes dedicated Ollama Search in webSearch but not chat', async () => {
    state.connection = {id:'search',provider:'ollama-search',isActive:true};
    const search = await buildModelsList(['webSearch']);
    const chat = await buildModelsList(['llm']);
    expect(search.some(m => m.id === 'ollama-search/search' && m.kind === 'webSearch')).toBe(true);
    expect(chat.some(m => m.id.startsWith('ollama-search/'))).toBe(false);
  });


  it("exposes configured web fetch as a separate model in the webFetch listing", async () => {
    state.connection = { id: "fetch", provider: "ollama", isActive: true, providerSpecificData: { enabledModels: [] } };
    const fetchModels = await buildModelsList(["webFetch"], { skipDynamicFetch: true });
    const chatModels = await buildModelsList(["llm"], { skipDynamicFetch: true });

    expect(fetchModels).toContainEqual(expect.objectContaining({ id: "ollama/fetch", kind: "webFetch" }));
    expect(chatModels.some((model) => model.id === "ollama/fetch")).toBe(false);
  });

});
