// GET /v1/models for an xai connection. The live catalog comes from
// GET https://api.x.ai/v1/models; the fetch runs through the mocked proxy
// module, so no test touches the network.
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ connection: {}, disabled: {}, custom: [], aliases: {}, combos: [] }));
const { fetchStub } = vi.hoisted(() => ({ fetchStub: vi.fn() }));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: async () => [state.connection],
  getCombos: async () => state.combos,
  getCustomModels: async () => state.custom,
  getModelAliases: async () => state.aliases,
}));
vi.mock("@/shared/constants/providers", async (importOriginal) => ({
  ...(await importOriginal()),
  FREE_PROVIDERS: {},
}));
vi.mock("@/models", () => ({ getProviderConnectionById: async () => state.connection }));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => state.disabled }));
vi.mock("../../open-sse/utils/proxyFetch.js", async (importOriginal) => ({
  ...(await importOriginal()),
  proxyAwareFetch: fetchStub,
}));

import { buildModelsList } from "@/app/api/v1/models/route.js";
import { GET as getModelInfo } from "@/app/api/v1/models/info/route.js";

const LIVE_CATALOG = {
  object: "list",
  data: [
    {
      id: "grok-4.7",
      aliases: ["grok-4.7-latest"],
      context_length: 500000,
      prompt_text_token_price: 20000,
      cached_prompt_text_token_price: 5000,
      completion_text_token_price: 60000,
      capabilities: {
        reasoning_effort: ["low", "medium", "high", "xhigh"],
        default_reasoning_effort: "high",
      },
    },
    { id: "grok-4.3", context_length: 1000000 },
  ],
};

const findModel = async (id) =>
  (await buildModelsList(["llm"])).find((model) => model.id === id);

describe("xai public model listing", () => {
  beforeEach(() => {
    state.connection = { id: "one", provider: "xai", isActive: true, apiKey: "test-key" };
    state.disabled = {};
    state.custom = [];
    state.aliases = {};
    state.combos = [];
    fetchStub.mockReset();
    fetchStub.mockImplementation(async () => Response.json(LIVE_CATALOG));
  });

  it("test_listing_when_xai_answers_live_publishes_the_live_catalog", async () => {
    const ids = (await buildModelsList(["llm"])).map((model) => model.id);
    expect(ids).toEqual(["xai/grok-4.7", "xai/grok-4.3"]);
  });

  it("test_listing_when_xai_answers_live_publishes_the_live_context_window", async () => {
    expect((await findModel("xai/grok-4.3")).context_length).toBe(1000000);
  });

  it("test_listing_when_xai_answers_live_publishes_the_ids_xai_accepts", async () => {
    expect((await findModel("xai/grok-4.7")).aliases).toEqual(["grok-4.7-latest"]);
  });

  it("test_listing_when_xai_answers_live_publishes_the_list_prices", async () => {
    expect((await findModel("xai/grok-4.7")).pricing).toEqual({ input: 2, output: 6, cached: 0.5 });
  });

  it("test_listing_when_xai_answers_live_publishes_the_upstream_effort_values", async () => {
    expect((await findModel("xai/grok-4.7")).reasoning_efforts).toEqual(["low", "medium", "high", "xhigh"]);
  });

  it("test_listing_when_xai_answers_live_publishes_the_upstream_default_effort", async () => {
    expect((await findModel("xai/grok-4.7")).default_reasoning_effort).toBe("high");
  });

  it("test_listing_when_xai_answers_live_keeps_the_gateway_thinking_levels", async () => {
    expect((await findModel("xai/grok-4.7")).thinking_levels).toContain("none");
  });

  it("test_listing_when_xai_refuses_falls_back_to_the_curated_catalog", async () => {
    // Another credential: the cached catalog of the first listing is keyed by
    // it, so this one reaches xAI and gets the refusal.
    state.connection.apiKey = "other-key";
    fetchStub.mockImplementation(async () => new Response(null, { status: 500 }));
    const ids = (await buildModelsList(["llm"])).map((model) => model.id);
    expect(ids).toContain("xai/grok-3");
  });

  it("test_listing_when_provider_uses_chat_search_exposes_web_search_but_not_fetch", async () => {
    const models = await buildModelsList(["webSearch", "webFetch"]);
    expect(models).toContainEqual(expect.objectContaining({
      id: "xai/search",
      kind: "webSearch",
      owned_by: "xai",
    }));
    expect(models.some((model) => model.id === "xai/fetch")).toBe(false);
  });


  it("test_listing_when_xai_live_models_are_listed_keeps_native_search_capability", async () => {
    expect((await findModel("xai/grok-4.7")).capabilities.search).toBe(true);
  });

});

  it("test_model_info_when_provider_uses_chat_search_describes_the_search_model", async () => {
    const response = await getModelInfo(new Request("http://localhost/v1/models/info?id=xai/search"));
    expect(response.status).toBe(200);
  });
