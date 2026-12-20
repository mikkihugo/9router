// Live model listings for key-listed OpenAI-style providers (Agnes and the others in
// KEYED_OPENAI_MODELS_URL_BY_PROVIDER) and for Muse, in /v1/models and the dashboard.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ connection: null }));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: async () => [db.connection],
  getCombos: async () => [],
  getCustomModels: async () => [],
  getModelAliases: async () => ({}),
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/models", () => ({ getProviderConnectionById: async () => db.connection }));
const proxy = vi.hoisted(() => ({ config: { source: "none" } }));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: async () => proxy.config,
  pickProxyPoolId: () => null,
}));
// Records the proxy options each listing request carries, then answers from the stubbed fetch.
const proxyFetch = vi.hoisted(() => ({ calls: [] }));
vi.mock("../../open-sse/utils/proxyFetch.js", async (importOriginal) => ({
  ...(await importOriginal()),
  proxyAwareFetch: async (url, options, proxyOptions) => {
    proxyFetch.calls.push({ url: String(url), proxyOptions });
    return globalThis.fetch(url, options);
  },
}));

import REGISTRY from "../../open-sse/providers/registry/index.js";
import {
  KEYED_OPENAI_MODELS_URL_BY_PROVIDER,
  clearKeyedOpenAiModelCache,
  parseKeyedOpenAiModelIds,
  resolveKeyedOpenAiModels,
} from "../../open-sse/services/keyedOpenAiModels.js";
import { MUSE_MODELS_URL, clearMuseModelCache } from "../../open-sse/services/museModels.js";
import { buildModelsList } from "@/app/api/v1/models/route.js";
import { GET as getDashboardModels } from "@/app/api/providers/[id]/models/route.js";

const AGNES_MODELS_URL = "https://apihub.agnes-ai.com/v1/models";
const LIVE_LISTING = {
  data: [
    { id: "agnes-3.0-pro" },
    { id: "agnes-3.0-flash" },
    { id: "agnes-image-2.5-flash" },
    { id: "agnes-video-3.0-preview" },
    { id: "agnes-audio-1.0" },
    { id: "omni-moderation-latest" },
  ],
};
const RESOLVED_POOL = { source: "pool", proxyPoolId: "pool-1", connectionProxyEnabled: true, connectionProxyUrl: "http://127.0.0.1:3128" };
const agnesConnection = (id, extra = {}) => ({ id, provider: "agnes", apiKey: `fixture-${id}`, isActive: true, ...extra });
const museConnection = (id) => ({ id, provider: "muse", apiKey: `fixture-${id}`, isActive: true });
const agnesIds = async () => (await buildModelsList(["llm"])).map(({ id }) => id).filter((id) => id.startsWith("agnes/"));
const requestedUrls = (stub) => stub.mock.calls.map(([url]) => String(url));
const listingFetch = (body) => vi.fn(async () => Response.json(body));
// Never answers; rejects only when the request's signal aborts.
const stalledFetch = async (url, options) => new Promise((resolve, reject) => {
  options.signal.addEventListener("abort", () => reject(options.signal.reason));
});

beforeEach(() => {
  clearKeyedOpenAiModelCache();
  clearMuseModelCache();
  proxy.config = { source: "none" };
  proxyFetch.calls.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("parseKeyedOpenAiModelIds", () => {
  it("keeps chat ids and drops image, video, audio and moderation ids", () => {
    expect(parseKeyedOpenAiModelIds(LIVE_LISTING)).toEqual(["agnes-3.0-pro", "agnes-3.0-flash"]);
  });

  it("keeps every chat model the mapped providers' registries declare", () => {
    const chatIds = REGISTRY
      .filter((provider) => KEYED_OPENAI_MODELS_URL_BY_PROVIDER[provider.id])
      .flatMap((provider) => (provider.models || []).filter((model) => !model.kind && !model.type).map((model) => model.id));

    expect(parseKeyedOpenAiModelIds({ data: chatIds.map((id) => ({ id })) })).toEqual([...new Set(chatIds)]);
  });
});

describe("resolveKeyedOpenAiModels", () => {
  it("sends the connection key as a bearer token to the provider listing", async () => {
    const fetchFn = listingFetch(LIVE_LISTING);

    await resolveKeyedOpenAiModels("agnes", { apiKey: "k1" }, { fetchFn });

    expect([fetchFn.mock.calls[0][0], fetchFn.mock.calls[0][1].headers.Authorization]).toEqual([AGNES_MODELS_URL, "Bearer k1"]);
  });

  it("reports only the status when the listing is refused", async () => {
    const fetchFn = async () => new Response("account a@b.c has no plan", { status: 401 });

    expect(await resolveKeyedOpenAiModels("agnes", { apiKey: "k1" }, { fetchFn })).toEqual({
      models: [],
      warning: "agnes model discovery failed (401)",
    });
  });

  it("answers a second call for the same key from the cache", async () => {
    const fetchFn = listingFetch(LIVE_LISTING);

    await resolveKeyedOpenAiModels("agnes", { apiKey: "k1" }, { fetchFn });
    await resolveKeyedOpenAiModels("agnes", { apiKey: "k1" }, { fetchFn });

    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("does not call a failing provider again within the cooldown", async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 503 }));

    await resolveKeyedOpenAiModels("agnes", { apiKey: "k1" }, { fetchFn });
    await resolveKeyedOpenAiModels("agnes", { apiKey: "k1" }, { fetchFn });

    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("gives up on a stalled provider after the timeout", async () => {
    const result = await resolveKeyedOpenAiModels("agnes", { apiKey: "k1" }, { fetchFn: stalledFetch, timeoutMs: 20 });

    expect(result).toEqual({ models: [], warning: "agnes model discovery failed: timed out" });
  });
});

describe("Agnes in /v1/models", () => {
  it("lists exactly the live chat models", async () => {
    db.connection = agnesConnection("live");
    vi.stubGlobal("fetch", listingFetch(LIVE_LISTING));

    expect((await agnesIds()).sort()).toEqual(["agnes/agnes-3.0-flash", "agnes/agnes-3.0-pro"]);
  });

  it("sends the listing through the connection's proxy", async () => {
    db.connection = agnesConnection("proxied");
    proxy.config = RESOLVED_POOL;
    vi.stubGlobal("fetch", listingFetch(LIVE_LISTING));

    await buildModelsList(["llm"]);

    expect(proxyFetch.calls.find(({ url }) => url === AGNES_MODELS_URL)?.proxyOptions).toMatchObject({ proxyPoolId: "pool-1" });
  });

  it("skips the live listing when the proxy settings cannot be read", async () => {
    db.connection = agnesConnection("proxy-error");
    proxy.config = { source: "error" };
    const fetchStub = listingFetch(LIVE_LISTING);
    vi.stubGlobal("fetch", fetchStub);

    await buildModelsList(["llm"]);

    expect(requestedUrls(fetchStub)).not.toContain(AGNES_MODELS_URL);
  });

  it("skips the live listing when the configured pool resolves to nothing", async () => {
    db.connection = agnesConnection("pool-missing");
    proxy.config = { source: "none", proxyPoolId: "pool-gone" };
    const fetchStub = listingFetch(LIVE_LISTING);
    vi.stubGlobal("fetch", fetchStub);

    await buildModelsList(["llm"]);

    expect(requestedUrls(fetchStub)).not.toContain(AGNES_MODELS_URL);
  });

  it("keeps the models a connection selected explicitly", async () => {
    db.connection = agnesConnection("selected", { providerSpecificData: { enabledModels: ["agnes-2.5-flash"] } });
    vi.stubGlobal("fetch", listingFetch(LIVE_LISTING));

    expect(await agnesIds()).toEqual(["agnes/agnes-2.5-flash"]);
  });

  it("asks the provider and falls back to the static seeds when the listing fails", async () => {
    db.connection = agnesConnection("offline");
    const fetchStub = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetchStub);

    const ids = await agnesIds();

    expect([requestedUrls(fetchStub).includes(AGNES_MODELS_URL), ids.includes("agnes/agnes-3.0-flash")]).toEqual([true, true]);
  });
});

describe("Muse in /v1/models", () => {
  it("sends the listing through the connection's proxy", async () => {
    db.connection = museConnection("proxied");
    proxy.config = RESOLVED_POOL;
    vi.stubGlobal("fetch", listingFetch({ data: [{ id: "muse-spark-1.3" }] }));

    await buildModelsList(["llm"]);

    expect(proxyFetch.calls.find(({ url }) => url === MUSE_MODELS_URL)?.proxyOptions).toMatchObject({ proxyPoolId: "pool-1" });
  });

  it("skips the live listing when the proxy settings cannot be read", async () => {
    db.connection = museConnection("proxy-error");
    proxy.config = { source: "error" };
    const fetchStub = listingFetch({ data: [{ id: "muse-spark-1.3" }] });
    vi.stubGlobal("fetch", fetchStub);

    await buildModelsList(["llm"]);

    expect(requestedUrls(fetchStub)).not.toContain(MUSE_MODELS_URL);
  });
});

describe("dashboard model import", () => {
  it("lists Agnes models from the shared listing URL", async () => {
    db.connection = agnesConnection("dashboard");
    const fetchStub = listingFetch(LIVE_LISTING);
    vi.stubGlobal("fetch", fetchStub);

    const reply = await getDashboardModels(new Request("http://localhost/api/providers/dashboard/models"), {
      params: Promise.resolve({ id: "dashboard" }),
    });

    expect([requestedUrls(fetchStub)[0], (await reply.json()).models.some(({ id }) => id === "agnes-3.0-pro")]).toEqual([AGNES_MODELS_URL, true]);
  });

  it("sends the Agnes listing through the connection's proxy", async () => {
    db.connection = agnesConnection("dashboard-proxied");
    proxy.config = RESOLVED_POOL;
    vi.stubGlobal("fetch", listingFetch(LIVE_LISTING));

    await getDashboardModels(new Request("http://localhost/api/providers/dashboard-proxied/models"), {
      params: Promise.resolve({ id: "dashboard-proxied" }),
    });

    expect(proxyFetch.calls.find(({ url }) => url === AGNES_MODELS_URL)?.proxyOptions).toMatchObject({ proxyPoolId: "pool-1" });
  });

  it("shows the static Agnes list instead of calling Agnes when the proxy settings cannot be read", async () => {
    db.connection = agnesConnection("dashboard-agnes-proxy-error");
    proxy.config = { source: "error" };
    const fetchStub = listingFetch(LIVE_LISTING);
    vi.stubGlobal("fetch", fetchStub);

    const reply = await getDashboardModels(new Request("http://localhost/api/providers/dashboard-agnes-proxy-error/models"), {
      params: Promise.resolve({ id: "dashboard-agnes-proxy-error" }),
    });

    expect([requestedUrls(fetchStub).includes(AGNES_MODELS_URL), (await reply.json()).models.some(({ id }) => id === "agnes-3.0-flash")]).toEqual([false, true]);
  });

  it("shows the static Muse list instead of calling Muse when the proxy settings cannot be read", async () => {
    db.connection = museConnection("dashboard-proxy-error");
    proxy.config = { source: "error" };
    const fetchStub = listingFetch({ data: [{ id: "muse-spark-1.3" }] });
    vi.stubGlobal("fetch", fetchStub);

    await getDashboardModels(new Request("http://localhost/api/providers/dashboard-proxy-error/models"), {
      params: Promise.resolve({ id: "dashboard-proxy-error" }),
    });

    expect(requestedUrls(fetchStub)).not.toContain(MUSE_MODELS_URL);
  });
});
