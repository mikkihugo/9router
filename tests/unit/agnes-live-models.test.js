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

import {
  clearKeyedOpenAiModelCache,
  parseKeyedOpenAiModelIds,
  resolveKeyedOpenAiModels,
} from "../../open-sse/services/keyedOpenAiModels.js";
import { buildModelsList } from "@/app/api/v1/models/route.js";

const AGNES_MODELS_URL = "https://apihub.agnes-ai.com/v1/models";
const LIVE_LISTING = {
  data: [
    { id: "agnes-3.0-pro" },
    { id: "agnes-3.0-flash" },
    { id: "agnes-image-2.5-flash" },
    { id: "agnes-video-3.0-preview" },
  ],
};
const connection = (id) => ({ id, provider: "agnes", apiKey: `fixture-${id}`, isActive: true });

beforeEach(() => {
  clearKeyedOpenAiModelCache();
  proxy.config = { source: "none" };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("keyed OpenAI-style model listing", () => {
  it("keeps chat ids and drops image and video ids", () => {
    expect(parseKeyedOpenAiModelIds(LIVE_LISTING)).toEqual(["agnes-3.0-pro", "agnes-3.0-flash"]);
  });

  it("sends the connection key as a bearer token to the provider listing", async () => {
    const fetchFn = vi.fn(async () => Response.json(LIVE_LISTING));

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
    const fetchFn = vi.fn(async () => Response.json(LIVE_LISTING));

    await resolveKeyedOpenAiModels("agnes", { apiKey: "k1" }, { fetchFn });
    await resolveKeyedOpenAiModels("agnes", { apiKey: "k1" }, { fetchFn });

    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

describe("Agnes in /v1/models", () => {
  it("lists a live model the static seeds do not have", async () => {
    db.connection = connection("live");
    vi.stubGlobal("fetch", async (url) => (String(url) === AGNES_MODELS_URL ? Response.json(LIVE_LISTING) : new Response(null, { status: 404 })));

    const ids = (await buildModelsList(["llm"])).map(({ id }) => id);

    expect(ids).toContain("agnes/agnes-3.0-pro");
  });

  it("does not list the image model as a chat model", async () => {
    db.connection = connection("kinds");
    vi.stubGlobal("fetch", async () => Response.json(LIVE_LISTING));

    const ids = (await buildModelsList(["llm"])).map(({ id }) => id);

    expect(ids).not.toContain("agnes/agnes-image-2.5-flash");
  });

  it("skips the live listing when the proxy settings cannot be read", async () => {
    db.connection = connection("proxy-error");
    proxy.config = { source: "error" };
    const fetchStub = vi.fn(async () => Response.json(LIVE_LISTING));
    vi.stubGlobal("fetch", fetchStub);

    await buildModelsList(["llm"]);

    expect(fetchStub.mock.calls.some(([url]) => String(url) === AGNES_MODELS_URL)).toBe(false);
  });

  it("falls back to the static seeds when the listing fails", async () => {
    db.connection = connection("offline");
    vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));

    const ids = (await buildModelsList(["llm"])).map(({ id }) => id);

    expect(ids).toContain("agnes/agnes-3.0-flash");
  });
});
