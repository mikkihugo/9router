import { beforeEach, expect, it, vi } from "vitest";
import { resolveOllamaCloudModels, clearOllamaCloudModelsCache, normalizeOllamaCloudModelId } from '../../open-sse/services/ollamaCloudModels.js';

beforeEach(() => {
  clearOllamaCloudModelsCache();
});

it('preserves catalog IDs, kinds and unknown context on failed details', async () => {
  const calls = [];
  const fetcher = async (url, opts) => {
    calls.push([url, opts]);
    if (url.endsWith('/api/tags')) return Response.json({models: [
      {name:'foo:cloud', capabilities:['completion','vision','tools','thinking']},
      {name:'clef:cloud', capabilities:['decision']},
      {name:'embed:cloud', capabilities:['embedding']},
      {name:'lost:cloud', capabilities:['completion']},
    ]});
    const {model} = JSON.parse(opts.body);
    if (model === 'lost') return new Response('', {status: 503});
    return Response.json({model_info: {'general.architecture':'gptoss', 'gptoss.context_length':131072}});
  };
  const {models} = await resolveOllamaCloudModels({}, {fetch: fetcher});
  expect(models.map(m => m.id)).toEqual(['foo','clef','embed','lost']);
  expect(models[0].kind).toBe('imageToText');
  expect(models[0].capabilities).toEqual({vision:true, tools:true, reasoning:true, contextWindow:131072});
  expect(models[1].kind).toBe('decision');
  expect(models[2].kind).toBe('embedding');
  expect(models[3].capabilities.contextWindow).toBeUndefined();
  expect(calls).toHaveLength(5);
});

it('normalizes duplicate cloud aliases and retains typed thinking metadata', async () => {
  const fetcher = async (url, opts) => url.endsWith('/api/tags')
    ? Response.json({models:[{name:'a:cloud',capabilities:['completion']},{name:'a',capabilities:['completion']},{name:'b:tag',capabilities:['completion']}]})
    : Response.json({thinking: JSON.parse(opts.body).model === 'a' ? {values:[true,false], default:false} : {values:['low','high'], default:'high'}});
  const {models} = await resolveOllamaCloudModels({}, {fetch: fetcher});
  expect(models.map(m => m.id)).toEqual(['a','b:tag']);
  expect(models[0].thinking).toEqual({values:[true,false], default:false});
  expect(models[1].thinking).toEqual({values:['low','high'], default:'high'});
});

it('shares a catalog load among simultaneous callers', async () => {
  const fetcher = vi.fn(async (url) => url.endsWith('/api/tags')
    ? Response.json({models: [{name: 'gemma4:31b', capabilities: ['completion']}]})
    : Response.json({}));
  await Promise.all([
    resolveOllamaCloudModels({}, {fetch: fetcher}),
    resolveOllamaCloudModels({}, {fetch: fetcher}),
  ]);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it.each([
  ['foo:cloud(high)', 'foo(high)'],
  ['gemma4:cloud(high)', 'gemma4:31b(high)'],
  ['gpt-oss:120b(high)', 'gpt-oss:120b(high)'],
])('normalizes %s while retaining the thinking override', (input, expected) => {
  expect(normalizeOllamaCloudModelId(input)).toBe(expected);
});


it('backs off persistent show failures without blocking warm reads', async () => {
  const startedAt = Date.now();
  const now = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
  let resolveFirstRetry;
  const firstRetry = new Promise(resolve => { resolveFirstRetry = resolve; });
  let showCalls = 0;
  const fetcher = async url => {
    if (url.endsWith('/api/tags')) return Response.json({ models: [{ name: 'gemma4:31b' }] });
    showCalls++;
    if (showCalls === 2) return firstRetry;
    return new Response(null, { status: 503 });
  };
  const lookup = () => resolveOllamaCloudModels({}, { fetch: fetcher });
  try {
    await lookup();
    const warm = lookup();
    resolveFirstRetry(new Response(null, { status: 503 }));
    await warm;
    await new Promise(resolve => setImmediate(resolve));
    await Promise.all([lookup(), lookup()]);
    expect(showCalls).toBe(2);

    now.mockReturnValue(startedAt + 5000);
    await lookup();
    expect(showCalls).toBe(3);
    await new Promise(resolve => setImmediate(resolve));
  } finally {
    now.mockRestore();
  }
});
