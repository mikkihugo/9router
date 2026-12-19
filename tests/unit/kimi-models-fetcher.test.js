/**
 * Kimi Code live model discovery (open-sse/services/kimiModels.js) and its
 * effect on GET /v1/models.
 *
 * The payload below is the one recorded 2026-12-19 from
 * GET https://api.kimi.com/coding/v1/models (metadata only, no credentials).
 * The service tests inject a fetch stub; the route test mocks the proxy fetch
 * module, so no test makes a live provider call.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { fetchStub } = vi.hoisted(() => ({ fetchStub: vi.fn() }));
const state = vi.hoisted(() => ({ connections: [] }));

vi.mock("../../open-sse/utils/proxyFetch.js", async (importOriginal) => ({
  ...(await importOriginal()),
  proxyAwareFetch: fetchStub,
}));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: async () => state.connections,
  getCombos: async () => [],
  getCustomModels: async () => [],
  getModelAliases: async () => ({}),
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/models", () => ({ getProviderConnectionById: async () => state.connections[0] }));
vi.mock("@/shared/constants/providers", async (importOriginal) => ({
  ...(await importOriginal()),
  FREE_PROVIDERS: {},
}));

import {
  KIMI_MODELS_URL,
  KIMI_DISCOVERY_TIMEOUT_MS,
  MAX_CACHED_ACCOUNTS,
  FAILURE_COOLDOWN_MS,
  clearKimiModelCache,
  kimiModelCacheSize,
  parseKimiModels,
  resolveKimiModels,
} from "../../open-sse/services/kimiModels.js";
import { buildModelsList } from "@/app/api/v1/models/route.js";

// Recorded live payload, verbatim field values.
const RECORDED_KIMI_CATALOG = {
  object: "list",
  first_id: "kimi-for-coding",
  last_id: "k3.1-pro",
  has_more: false,
  data: [
    {
      id: "kimi-for-coding",
      object: "model",
      type: "model",
      created: 1761264000,
      created_at: "2025-10-24T00:00:00Z",
      display_name: "K2.8 Preview",
      context_length: 1048576,
      supports_reasoning: true,
      supports_image_in: true,
      supports_video_in: true,
      supports_dynamic_tools: true,
      supports_thinking_type: "only",
      think_efforts: {
        support: true,
        valid_efforts: ["low", "high", "max"],
        default_effort: "max",
      },
      modalities: { input: ["text", "image", "video"], output: ["text"] },
      reasoning: { type: "enabled", effort: "max" },
      tools: { dynamic_load: true },
      limit: { context: 1048576 },
    },
    {
      id: "kimi-for-coding-highspeed",
      display_name: "K2.7 Code Highspeed",
      context_length: 262144,
      supports_reasoning: true,
      supports_image_in: true,
      supports_video_in: true,
      supports_dynamic_tools: false,
      limit: { context: 262144 },
    },
    { id: "k3.1-pro-highspeed", display_name: "K3.1 Pro Highspeed 2x Usage Cost", context_length: 1048576 },
    { id: "k3", display_name: "K3", context_length: 1048576 },
    { id: "k3-256k", display_name: "K3-256k", context_length: 262144 },
    { id: "k3.1-pro", display_name: "K3.1 Pro", context_length: 1048576 },
  ],
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function modelById(models, id) {
  return models.find((model) => model.id === id);
}

describe("parseKimiModels", () => {
  it("test_parse_when_the_recorded_catalog_is_read_publishes_every_live_model", () => {
    expect(parseKimiModels(RECORDED_KIMI_CATALOG).map((model) => model.id)).toEqual([
      "kimi-for-coding",
      "kimi-for-coding-highspeed",
      "k3.1-pro-highspeed",
      "k3",
      "k3-256k",
      "k3.1-pro",
    ]);
  });

  it("test_parse_when_the_catalog_is_read_publishes_the_live_context_window", () => {
    const models = parseKimiModels(RECORDED_KIMI_CATALOG);
    expect(modelById(models, "kimi-for-coding").capabilities.contextWindow).toBe(1048576);
    expect(modelById(models, "kimi-for-coding-highspeed").capabilities.contextWindow).toBe(262144);
    expect(modelById(models, "k3-256k").capabilities.contextWindow).toBe(262144);
  });

  it("test_parse_when_the_catalog_is_read_publishes_the_display_name", () => {
    expect(modelById(parseKimiModels(RECORDED_KIMI_CATALOG), "kimi-for-coding").name).toBe("K2.8 Preview");
  });

  it("test_parse_when_the_row_states_the_modalities_publishes_the_capability_flags", () => {
    const model = modelById(parseKimiModels(RECORDED_KIMI_CATALOG), "kimi-for-coding");
    expect(model.capabilities).toMatchObject({ vision: true, videoInput: true, reasoning: true });
  });

  it("test_parse_when_the_row_omits_a_flag_publishes_no_false_for_it", () => {
    const model = modelById(parseKimiModels(RECORDED_KIMI_CATALOG), "k3-256k");
    expect(model.capabilities).not.toHaveProperty("vision");
    expect(model.capabilities).not.toHaveProperty("videoInput");
    expect(model.capabilities).not.toHaveProperty("reasoning");
  });

  it("test_parse_when_the_row_states_the_efforts_publishes_them_with_the_default", () => {
    const model = modelById(parseKimiModels(RECORDED_KIMI_CATALOG), "kimi-for-coding");
    expect(model.thinking).toEqual({ values: ["low", "high", "max"], default: "max" });
  });

  it("test_parse_when_the_row_states_no_efforts_publishes_no_thinking", () => {
    expect(modelById(parseKimiModels(RECORDED_KIMI_CATALOG), "k3-256k")).not.toHaveProperty("thinking");
  });

  it("test_parse_when_the_payload_holds_junk_rows_publishes_only_the_usable_ones", () => {
    const models = parseKimiModels({
      data: [
        null,
        "not-an-object",
        { display_name: "no id" },
        { id: "   " },
        { id: "k3" },
        { id: "k3" },
        { id: " k3.1-pro " },
      ],
    });
    expect(models.map((model) => model.id)).toEqual(["k3", "k3.1-pro"]);
  });

  it("test_parse_when_the_context_length_is_not_a_positive_integer_publishes_no_window", () => {
    const models = parseKimiModels({
      data: [
        { id: "null-window", context_length: null },
        { id: "zero-window", context_length: 0 },
        { id: "negative-window", context_length: -1 },
        { id: "fractional-window", context_length: 1024.5 },
        { id: "string-window", context_length: "1048576" },
      ],
    });
    expect(models.every((model) => !("contextWindow" in model.capabilities))).toBe(true);
  });

  it("test_parse_when_only_the_limit_carries_the_window_publishes_it", () => {
    const models = parseKimiModels({ data: [{ id: "k3-256k", limit: { context: 262144 } }] });
    expect(models[0].capabilities.contextWindow).toBe(262144);
  });
});

describe("resolveKimiModels", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearKimiModelCache();
  });

  it("test_resolve_when_the_catalog_is_fetched_publishes_the_live_models", async () => {
    const fetchFn = vi.fn().mockImplementation(async () => jsonResponse(RECORDED_KIMI_CATALOG));
    const result = await resolveKimiModels({ accessToken: "oauth-token" }, { fetchFn });
    expect(result.models.length).toBe(6);
    expect(result.warning).toBeUndefined();
  });

  it("test_resolve_when_the_catalog_is_fetched_calls_the_kimi_code_models_endpoint", async () => {
    const fetchFn = vi.fn().mockImplementation(async () => jsonResponse(RECORDED_KIMI_CATALOG));
    await resolveKimiModels({ accessToken: "oauth-token" }, { fetchFn });
    expect(fetchFn.mock.calls[0][0]).toBe(KIMI_MODELS_URL);
  });

  it("test_resolve_when_the_catalog_is_fetched_sends_the_bearer_token", async () => {
    const fetchFn = vi.fn().mockImplementation(async () => jsonResponse(RECORDED_KIMI_CATALOG));
    await resolveKimiModels({ accessToken: "oauth-token" }, { fetchFn });
    expect(fetchFn.mock.calls[0][1].headers.Authorization).toBe("Bearer oauth-token");
  });

  it("test_resolve_when_the_catalog_is_fetched_sends_the_kimi_client_headers", async () => {
    const fetchFn = vi.fn().mockImplementation(async () => jsonResponse(RECORDED_KIMI_CATALOG));
    await resolveKimiModels(
      { accessToken: "oauth-token", providerSpecificData: { deviceId: "device-1" } },
      { fetchFn },
    );
    expect(fetchFn.mock.calls[0][1].headers["X-Msh-Device-Id"]).toBe("device-1");
  });

  it("test_resolve_when_the_connection_has_no_credential_publishes_no_models", async () => {
    const fetchFn = vi.fn();
    const result = await resolveKimiModels({}, { fetchFn });
    expect(result.models).toEqual([]);
    expect(result.warning).toBeTruthy();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("test_resolve_when_the_key_is_a_moonshot_platform_key_publishes_no_models", async () => {
    const fetchFn = vi.fn();
    const result = await resolveKimiModels({ apiKey: "sk-platform-key" }, { fetchFn });
    expect(result.models).toEqual([]);
    expect(result.warning).toBeTruthy();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("test_resolve_when_the_upstream_refuses_publishes_the_status_only", async () => {
    const fetchFn = vi.fn().mockImplementation(async () => jsonResponse({ error: "account 42 is not entitled" }, 401));
    const result = await resolveKimiModels({ accessToken: "oauth-token" }, { fetchFn });
    expect(result.models).toEqual([]);
    expect(result.warning).toBe("Kimi model discovery failed (401)");
    expect(result.warning).not.toContain("42");
  });

  it("test_resolve_when_the_upstream_forbids_publishes_the_status_only", async () => {
    const fetchFn = vi.fn().mockImplementation(async () => jsonResponse({ error: "forbidden" }, 403));
    const result = await resolveKimiModels({ accessToken: "oauth-token" }, { fetchFn });
    expect(result.models).toEqual([]);
    expect(result.warning).toBe("Kimi model discovery failed (403)");
  });

  it("test_resolve_when_the_body_is_not_json_publishes_no_models", async () => {
    const fetchFn = vi.fn().mockImplementation(async () => new Response("<html>account 42</html>", { status: 200 }));
    const result = await resolveKimiModels({ accessToken: "oauth-token" }, { fetchFn });
    expect(result.models).toEqual([]);
    expect(result.warning).toBe("Kimi model discovery failed: invalid JSON in response");
    expect(result.warning).not.toContain("42");
  });

  it("test_resolve_when_the_request_fails_publishes_no_models", async () => {
    const fetchFn = vi.fn().mockRejectedValue(new Error("ECONNREFUSED 10.0.0.7:443"));
    const result = await resolveKimiModels({ accessToken: "oauth-token" }, { fetchFn });
    expect(result.models).toEqual([]);
    expect(result.warning).toBe("Kimi model discovery failed: request failed");
  });

  it("test_resolve_when_the_catalog_is_empty_publishes_no_models", async () => {
    const fetchFn = vi.fn().mockImplementation(async () => jsonResponse({ object: "list", data: [] }));
    const result = await resolveKimiModels({ accessToken: "oauth-token" }, { fetchFn });
    expect(result.models).toEqual([]);
    expect(result.warning).toBeTruthy();
  });

  it("test_resolve_when_the_discovery_is_bounded_publishes_the_timeout_warning", async () => {
    expect(KIMI_DISCOVERY_TIMEOUT_MS).toBeGreaterThanOrEqual(5000);
    expect(KIMI_DISCOVERY_TIMEOUT_MS).toBeLessThanOrEqual(10000);
    const fetchFn = vi.fn(() => new Promise(() => {}));
    const startedAt = Date.now();
    const result = await resolveKimiModels({ accessToken: "oauth-token" }, { fetchFn, timeoutMs: 50 });
    expect(result.models).toEqual([]);
    expect(result.warning).toBe("Kimi model discovery failed: timed out");
    expect(Date.now() - startedAt).toBeLessThan(5000);
  });

  it("test_resolve_when_the_same_credential_is_resolved_twice_fetches_once", async () => {
    const fetchFn = vi.fn().mockImplementation(async () => jsonResponse(RECORDED_KIMI_CATALOG));
    await resolveKimiModels({ accessToken: "oauth-token" }, { fetchFn });
    await resolveKimiModels({ accessToken: "oauth-token" }, { fetchFn });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("test_resolve_when_many_credentials_are_resolved_stays_bounded", async () => {
    const fetchFn = vi.fn().mockImplementation(async () => jsonResponse(RECORDED_KIMI_CATALOG));
    for (let index = 0; index < MAX_CACHED_ACCOUNTS + 5; index += 1) {
      await resolveKimiModels({ accessToken: `token-${index}` }, { fetchFn });
    }
    expect(kimiModelCacheSize()).toBe(MAX_CACHED_ACCOUNTS);
  });
});

describe("resolveKimiModels failure cooldown", () => {
  beforeEach(() => {
    clearKimiModelCache();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it("test_failed_listing_when_repeated_within_the_cooldown_does_not_fetch_again", async () => {
    const fetchFn = vi.fn(async () => jsonResponse({}, 500));
    await resolveKimiModels({ accessToken: "tok" }, { fetchFn });
    const second = await resolveKimiModels({ accessToken: "tok" }, { fetchFn });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(second.warning).toContain("500");
  });

  it("test_failed_listing_when_the_cooldown_has_passed_fetches_again", async () => {
    const fetchFn = vi.fn(async () => jsonResponse({}, 500));
    await resolveKimiModels({ accessToken: "tok" }, { fetchFn });
    vi.advanceTimersByTime(FAILURE_COOLDOWN_MS + 1);
    await resolveKimiModels({ accessToken: "tok" }, { fetchFn });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("test_failed_listing_when_a_refresh_is_forced_fetches_again", async () => {
    const fetchFn = vi.fn(async () => jsonResponse({}, 500));
    await resolveKimiModels({ accessToken: "tok" }, { fetchFn });
    await resolveKimiModels({ accessToken: "tok" }, { fetchFn, forceRefresh: true });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("test_listings_when_concurrent_share_one_upstream_request", async () => {
    const fetchFn = vi.fn(async () => jsonResponse(RECORDED_KIMI_CATALOG));
    const results = await Promise.all([
      resolveKimiModels({ accessToken: "tok" }, { fetchFn }),
      resolveKimiModels({ accessToken: "tok" }, { fetchFn }),
    ]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(results.map((result) => result.models.length)).toEqual([6, 6]);
  });
});

describe("GET /v1/models with the live Kimi catalog", () => {
  const KIMI_CONNECTION = {
    id: "kimi-one",
    provider: "kimi",
    isActive: true,
    accessToken: "oauth-token",
  };
  const OPENAI_CONNECTION = {
    id: "openai-one",
    provider: "openai",
    isActive: true,
    apiKey: "sk-openai-test",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    clearKimiModelCache();
    fetchStub.mockImplementation(async () => jsonResponse(RECORDED_KIMI_CATALOG));
  });

  afterEach(() => {
    state.connections = [];
  });

  it("test_listing_when_the_live_catalog_answers_publishes_the_live_context_window", async () => {
    // The live window wins over the curated table.
    fetchStub.mockImplementation(async () => jsonResponse({
      object: "list",
      data: [{ id: "kimi-for-coding", display_name: "K2.8 Preview", context_length: 524288 }],
    }));
    state.connections = [KIMI_CONNECTION, OPENAI_CONNECTION];
    const models = await buildModelsList(["llm"]);
    expect(models.find((model) => model.id === "kimi/kimi-for-coding")).toMatchObject({
      context_length: 524288,
      capabilities: { contextWindow: 524288 },
    });
  });

  it("test_listing_when_the_live_catalog_answers_publishes_the_live_models", async () => {
    state.connections = [KIMI_CONNECTION, OPENAI_CONNECTION];
    const models = await buildModelsList(["llm"]);
    const ids = models.map((model) => model.id);
    expect(ids).toContain("kimi/k3-256k");
    expect(ids).toContain("kimi/kimi-for-coding");
  });

  it("test_listing_when_the_live_catalog_answers_leaves_other_providers_unchanged", async () => {
    state.connections = [OPENAI_CONNECTION];
    const before = (await buildModelsList(["llm"])).filter((model) => model.id.startsWith("openai/"));
    state.connections = [KIMI_CONNECTION, OPENAI_CONNECTION];
    const after = (await buildModelsList(["llm"])).filter((model) => model.id.startsWith("openai/"));
    expect(after).toEqual(before);
  });

  it("test_listing_when_the_live_catalog_falls_back_publishes_the_curated_context_window", async () => {
    fetchStub.mockImplementation(async () => jsonResponse({ error: "nope" }, 401));
    state.connections = [KIMI_CONNECTION, OPENAI_CONNECTION];
    const models = await buildModelsList(["llm"]);
    expect(models.find((model) => model.id === "kimi/kimi-for-coding")).toMatchObject({
      context_length: 1048576,
    });
  });

  it("test_listing_when_the_live_catalog_falls_back_publishes_no_live_only_model", async () => {
    fetchStub.mockImplementation(async () => jsonResponse({ error: "nope" }, 401));
    state.connections = [KIMI_CONNECTION, OPENAI_CONNECTION];
    const models = await buildModelsList(["llm"]);
    expect(models.map((model) => model.id)).not.toContain("kimi/k3-256k");
  });
});
