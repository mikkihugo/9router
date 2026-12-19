// ChatGPT plan live roster: GET https://api.openai.com/v1/models.
//
// The plan access token the inference path sends also lists the account roster.
// The proxy fetch module is mocked, so no test touches the network.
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
import {
  CHATGPT_MODELS_URL,
  clearChatgptModelCache,
  parseChatgptModels,
  resolveChatgptModels,
} from "../../open-sse/services/chatgptModels.js";

// "gpt-6.4-nova" is not in the curated registry list and "gpt-5.6-luna" is
// curated but absent here: the roster therefore owns the published lineup.
const ROSTER = {
  models: [
    { slug: "gpt-6.4-nova", display_name: "GPT-6.4 Nova", visibility: "list", context_window: 272000 },
    { slug: "gpt-6.3-astra", display_name: "GPT-6.3 Astra", visibility: "list" },
    { slug: "gpt-hidden", display_name: "GPT Hidden", visibility: "hidden" },
  ],
};

const connection = (accessToken) => ({
  id: "one",
  provider: "chatgpt",
  isActive: true,
  accessToken,
});

beforeEach(() => {
  clearChatgptModelCache();
  state.connection = connection("token-a");
  state.disabled = {};
  state.custom = [];
  state.aliases = {};
  state.combos = [];
  fetchStub.mockReset();
  fetchStub.mockImplementation(async () => Response.json(ROSTER));
});

describe("parseChatgptModels", () => {
  it("test_parse_when_roster_lists_models_publishes_only_visible_rows", () => {
    expect(parseChatgptModels(ROSTER).map((model) => model.id)).toEqual(["gpt-6.4-nova", "gpt-6.3-astra"]);
  });

  it("test_parse_when_roster_row_carries_a_label_uses_the_upstream_display_name", () => {
    expect(parseChatgptModels(ROSTER)[0].name).toBe("GPT-6.4 Nova");
  });

  it("test_parse_when_roster_row_omits_the_label_derives_the_name_from_the_slug", () => {
    expect(parseChatgptModels({ models: [{ slug: "gpt-6.2-sol", visibility: "list" }] })[0].name).toBe("GPT 6.2 Sol");
  });

  it("test_parse_when_roster_row_states_a_context_window_keeps_it", () => {
    expect(parseChatgptModels(ROSTER)[0].contextLength).toBe(272000);
  });

  it("test_parse_when_roster_rows_are_malformed_skips_them", () => {
    const models = parseChatgptModels({
      models: [null, "x", { slug: 5 }, { slug: "gpt-6.2-sol", visibility: "list" }, { slug: "gpt-6.2-sol", visibility: "list" }],
    });
    expect(models.map((model) => model.id)).toEqual(["gpt-6.2-sol"]);
  });

  it("test_parse_when_a_roster_row_names_a_media_family_skips_it", () => {
    const models = parseChatgptModels({
      models: [
        { slug: "gpt-6.2-sol", visibility: "list" },
        { slug: "gpt-image-2.5", visibility: "list" },
        { slug: "gpt-4o-realtime-preview", visibility: "list" },
        { slug: "gpt-4o-audio-preview", visibility: "list" },
      ],
    });
    expect(models.map((model) => model.id)).toEqual(["gpt-6.2-sol"]);
  });

  it("test_parse_when_a_roster_row_carries_an_unusable_slug_skips_it", () => {
    const models = parseChatgptModels({
      models: [
        { slug: "gpt 6.2 sol", visibility: "list" },
        { slug: "", visibility: "list" },
        { slug: "gpt-6.2-sol", visibility: "list" },
      ],
    });
    expect(models.map((model) => model.id)).toEqual(["gpt-6.2-sol"]);
  });

  it("test_parse_when_the_body_has_no_roster_returns_no_models", () => {
    expect(parseChatgptModels({ data: [{ id: "gpt-4o" }] })).toEqual([]);
  });
});

describe("resolveChatgptModels", () => {
  it("test_resolve_when_the_account_has_a_token_asks_the_plan_roster_with_it", async () => {
    const fetchFn = vi.fn(async () => Response.json(ROSTER));
    await resolveChatgptModels({ accessToken: "plan-token" }, { fetchFn });
    expect(fetchFn).toHaveBeenCalledWith(
      CHATGPT_MODELS_URL,
      expect.objectContaining({ headers: { Authorization: "Bearer plan-token", Accept: "application/json" } }),
      null,
    );
  });

  it("test_resolve_when_the_roster_answers_publishes_its_rows", async () => {
    const result = await resolveChatgptModels({ accessToken: "plan-token" }, { fetchFn: vi.fn(async () => Response.json(ROSTER)) });
    expect(result.models.map((model) => model.id)).toEqual(["gpt-6.4-nova", "gpt-6.3-astra"]);
  });

  it("test_resolve_when_the_roster_answers_publishes_the_live_context_window", async () => {
    const result = await resolveChatgptModels({ accessToken: "plan-token" }, { fetchFn: vi.fn(async () => Response.json(ROSTER)) });
    expect(result.models[0].capabilities.contextWindow).toBe(272000);
  });

  it("test_resolve_when_the_account_refuses_reports_the_status_only", async () => {
    const result = await resolveChatgptModels(
      { accessToken: "plan-token" },
      { fetchFn: vi.fn(async () => new Response("account detail", { status: 401 })) },
    );
    expect(result).toEqual({ models: [], warning: "ChatGPT model discovery failed (401)" });
  });

  it("test_resolve_when_the_request_fails_reports_the_category_only", async () => {
    const result = await resolveChatgptModels(
      { accessToken: "plan-token" },
      { fetchFn: vi.fn(async () => { throw new Error("secret proxy url"); }) },
    );
    expect(result.warning).toBe("ChatGPT model discovery failed: request failed");
  });

  it("test_resolve_when_the_account_has_no_token_does_not_ask", async () => {
    const fetchFn = vi.fn(async () => Response.json(ROSTER));
    const result = await resolveChatgptModels({}, { fetchFn });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(result.warning).toMatch(/missing/);
  });

  it("test_resolve_when_the_same_account_is_asked_twice_serves_the_second_from_the_cache", async () => {
    const fetchFn = vi.fn(async () => Response.json(ROSTER));
    await resolveChatgptModels({ accessToken: "plan-token" }, { fetchFn });
    await resolveChatgptModels({ accessToken: "plan-token" }, { fetchFn });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("test_resolve_when_another_account_is_asked_never_reuses_the_first_roster", async () => {
    const fetchFn = vi.fn(async (url, init) => {
      const token = init.headers.Authorization.replace("Bearer ", "");
      return Response.json({ models: [{ slug: `${token}-only`, display_name: token, visibility: "list" }] });
    });
    await resolveChatgptModels({ accessToken: "first" }, { fetchFn });
    const other = await resolveChatgptModels({ accessToken: "second" }, { fetchFn });
    expect(other.models.map((model) => model.id)).toEqual(["second-only"]);
  });
});

describe("resolveChatgptModels failure cooldown", () => {
  const failing = () => vi.fn(async () => new Response("{}", { status: 500 }));

  it("test_failed_listing_when_repeated_within_the_cooldown_does_not_fetch_again", async () => {
    const fetchFn = failing();
    await resolveChatgptModels({ accessToken: "tok" }, { fetchFn });
    const second = await resolveChatgptModels({ accessToken: "tok" }, { fetchFn });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(second.warning).toContain("500");
  });

  it("test_failed_listing_when_a_refresh_is_forced_fetches_again", async () => {
    const fetchFn = failing();
    await resolveChatgptModels({ accessToken: "tok" }, { fetchFn });
    await resolveChatgptModels({ accessToken: "tok" }, { fetchFn, forceRefresh: true });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("test_listings_when_concurrent_share_one_upstream_request", async () => {
    const fetchFn = failing();
    await Promise.all([
      resolveChatgptModels({ accessToken: "tok" }, { fetchFn }),
      resolveChatgptModels({ accessToken: "tok" }, { fetchFn }),
    ]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

describe("GET /v1/models", () => {
  it("test_listing_when_the_account_has_a_roster_publishes_it_instead_of_the_curated_list", async () => {
    const ids = (await buildModelsList(["llm"])).map((model) => model.id);
    expect(ids).toEqual(["cgt/gpt-6.4-nova", "cgt/gpt-6.3-astra"]);
  });

  it("test_listing_when_the_account_has_a_roster_publishes_the_live_context_window", async () => {
    const model = (await buildModelsList(["llm"])).find((entry) => entry.id === "cgt/gpt-6.4-nova");
    expect(model.context_length).toBe(272000);
  });

  it("test_listing_when_the_roster_cannot_be_read_falls_back_to_the_curated_catalog", async () => {
    state.connection = connection("token-b");
    fetchStub.mockImplementation(async () => new Response(null, { status: 500 }));
    const ids = (await buildModelsList(["llm"])).map((model) => model.id);
    expect(ids).toContain("cgt/gpt-5.6-luna");
  });

  it("test_listing_when_another_account_is_connected_publishes_only_its_own_roster", async () => {
    state.connection = connection("token-b");
    fetchStub.mockImplementation(async (url, init) => {
      const token = init.headers.Authorization.replace("Bearer ", "");
      return Response.json({ models: [{ slug: `${token}-only`, display_name: token, visibility: "list" }] });
    });
    const ids = (await buildModelsList(["llm"])).map((model) => model.id);
    expect(ids).toEqual(["cgt/token-b-only"]);
  });
});
