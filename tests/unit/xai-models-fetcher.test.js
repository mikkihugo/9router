/**
 * xAI live model discovery (services/xaiModels.js). The sample payload below is
 * recorded from GET https://api.x.ai/v1/models (metadata only, no credentials).
 * fetch is mocked per the grok-cli-models pattern: no test makes a live
 * provider call. Asserts the metadata mapping ($/1M prices incl. long-context
 * tiers, aliases, reasoning efforts), the credential handling (API key, OAuth
 * refresh on 401) and the failure paths (missing credential, upstream
 * refusal, transport error).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../open-sse/services/oauthCredentialManager.js", () => ({
  refreshProviderCredentials: vi.fn(),
}));

import { refreshProviderCredentials } from "../../open-sse/services/oauthCredentialManager.js";
import {
  XAI_MODELS_URL,
  parseXaiModels,
  mergeCuratedXaiModels,
  resolveXaiModels,
  clearXaiModelCache,
  xaiModelCacheSize,
} from "../../open-sse/services/xaiModels.js";

// Recorded live payload (subset, verbatim field values) + edge cases: a voice
// model outside the LLM/image/video families, a duplicate id and junk rows.
const SAMPLE_XAI_MODELS_PAYLOAD = {
  object: "list",
  data: [
    {
      id: "grok-4.7",
      aliases: ["grok-4.7-latest"],
      context_length: 500000,
      created: 1788307200,
      object: "model",
      owned_by: "xai",
      prompt_text_token_price: 20000,
      cached_prompt_text_token_price: 5000,
      prompt_image_token_price: 20000,
      completion_text_token_price: 60000,
      prompt_text_token_price_long_context: 40000,
      cached_prompt_text_token_price_long_context: 10000,
      completion_text_token_price_long_context: 120000,
      long_context_threshold: 200000,
      capabilities: {
        reasoning_effort: ["low", "medium", "high", "xhigh"],
        default_reasoning_effort: "high",
      },
    },
    {
      id: "grok-4.3",
      aliases: ["grok-4.3-latest"],
      context_length: 1000000,
      prompt_text_token_price: 12500,
      cached_prompt_text_token_price: 2000,
      completion_text_token_price: 25000,
      prompt_text_token_price_long_context: 25000,
      cached_prompt_text_token_price_long_context: 4000,
      completion_text_token_price_long_context: 50000,
      long_context_threshold: 200000,
      capabilities: {
        reasoning_effort: ["none", "low", "medium", "high", "xhigh"],
        default_reasoning_effort: "low",
      },
    },
    {
      id: "grok-4.20-0309-reasoning",
      aliases: ["grok-4.20-reasoning-latest", "grok-4.20", "grok-4.20-reasoning"],
      context_length: 1000000,
      prompt_text_token_price: 12500,
      cached_prompt_text_token_price: 2000,
      completion_text_token_price: 25000,
    },
    {
      id: "grok-4.20-multi-agent-0309",
      aliases: ["grok-4.20-multi-agent", "grok-4.20-multi-agent-latest"],
      context_length: 1000000,
      prompt_text_token_price: 12500,
      cached_prompt_text_token_price: 2000,
      completion_text_token_price: 25000,
    },
    {
      id: "grok-imagine-image",
      aliases: ["grok-imagine-image-2026-03-02"],
      context_length: 16000,
      image_price: 200000000,
    },
    {
      id: "grok-imagine-video-1.5",
      aliases: ["grok-imagine-video-1.5-preview", "grok-imagine-video-1.5-2026-05-30"],
    },
    { id: "grok-voice-3.0", context_length: 65536 },
    { id: "grok-4.7", context_length: 500000 },
    null,
    { context_length: 1000 },
  ],
};

const GROK_4_7_PRICING = {
  input: 2.00, output: 6.00, cached: 0.50,
  long_context: { threshold: 200000, input: 4.00, output: 12.00, cached: 1.00 },
};
const GROK_1M_CONTEXT_PRICING = {
  input: 1.25, output: 2.50, cached: 0.20,
  long_context: { threshold: 200000, input: 2.50, output: 5.00, cached: 0.40 },
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function parsedById(id) {
  return parseXaiModels(SAMPLE_XAI_MODELS_PAYLOAD).find((model) => model.id === id);
}

describe("parseXaiModels metadata mapping", () => {
  it("maps the live grok-4.7 entry onto a registry-shaped model", () => {
    expect(parsedById("grok-4.7")).toEqual({
      id: "grok-4.7",
      name: "Grok 4.7",
      contextLength: 500000,
      aliases: ["grok-4.7-latest"],
      reasoningEfforts: ["low", "medium", "high", "xhigh"],
      defaultReasoningEffort: "high",
      pricing: GROK_4_7_PRICING,
    });
  });

  it("converts integer token prices to $/1M incl. the long-context tier", () => {
    expect(parsedById("grok-4.3").pricing).toEqual(GROK_1M_CONTEXT_PRICING);
  });

  it("keeps the live aliases", () => {
    expect(parsedById("grok-4.20-0309-reasoning").aliases).toEqual([
      "grok-4.20-reasoning-latest", "grok-4.20", "grok-4.20-reasoning",
    ]);
  });

  it("maps reasoning efforts incl. none and the model default", () => {
    const model = parsedById("grok-4.3");
    expect(model.reasoningEfforts).toEqual(["none", "low", "medium", "high", "xhigh"]);
    expect(model.defaultReasoningEffort).toBe("low");
  });

  it("omits reasoning metadata the catalog does not declare", () => {
    const model = parsedById("grok-4.20-0309-reasoning");
    expect(model.reasoningEfforts).toBeUndefined();
    expect(model.defaultReasoningEffort).toBeUndefined();
  });

  it("omits the prices the catalog does not publish", () => {
    expect(parsedById("grok-imagine-video-1.5").pricing).toBeUndefined();
  });
});

describe("parseXaiModels model kinds", () => {
  it("test_parsed_llm_when_listed_carries_no_per_model_wire_format", () => {
    const pinned = parseXaiModels(SAMPLE_XAI_MODELS_PAYLOAD)
      .filter((model) => "targetFormat" in model || "supportedFormats" in model);
    expect(pinned).toEqual([]);
  });

  it("classifies imagine image and video models onto their media kinds", () => {
    expect(parsedById("grok-imagine-image")).toMatchObject({
      kind: "image",
      params: ["n", "response_format"],
      contextLength: 16000,
    });
    expect(parsedById("grok-imagine-video-1.5")).toMatchObject({
      kind: "video",
      params: ["duration", "aspect_ratio", "resolution"],
    });
  });

  it("skips unknown families, duplicate ids and junk rows", () => {
    const models = parseXaiModels(SAMPLE_XAI_MODELS_PAYLOAD);
    expect(models.map((model) => model.id)).toEqual([
      "grok-4.7", "grok-4.3", "grok-4.20-0309-reasoning", "grok-4.20-multi-agent-0309",
      "grok-imagine-image", "grok-imagine-video-1.5",
    ]);
  });

  it("never treats an image id as a chat model", () => {
    const models = parseXaiModels({
      data: [{ id: "grok-2-image-1212", context_length: 16000 }],
    });
    expect(models).toEqual([]);
  });
});

describe("resolveXaiModels", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearXaiModelCache();
  });

  it("fetches the live catalog with the API key when no OAuth token is present", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(SAMPLE_XAI_MODELS_PAYLOAD));
    const result = await resolveXaiModels({ apiKey: "xai-key" }, { fetchFn });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn.mock.calls[0][0]).toBe(XAI_MODELS_URL);
    expect(fetchFn.mock.calls[0][1].headers.Authorization).toBe("Bearer xai-key");
    expect(result.models.length).toBe(6);
    expect(result.warning).toBeUndefined();
  });

  it("enriches the context window of a live model", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(SAMPLE_XAI_MODELS_PAYLOAD));
    const result = await resolveXaiModels({ apiKey: "xai-key" }, { fetchFn });
    const grok43 = result.models.find((model) => model.id === "grok-4.3");
    expect(grok43.contextLength).toBe(1000000);
    expect(grok43.capabilities.contextWindow).toBe(1000000);
    expect(grok43.capabilities.reasoning).toBe(true);
  });

  it("refreshes and retries on 401, persisting the refreshed credentials", async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ error: "expired" }, 401))
      .mockResolvedValueOnce(jsonResponse(SAMPLE_XAI_MODELS_PAYLOAD));
    const onCredentialsRefreshed = vi.fn();
    refreshProviderCredentials.mockResolvedValue({ accessToken: "new-token" });

    const result = await resolveXaiModels({
      accessToken: "old-token",
      refreshToken: "refresh-token",
    }, { fetchFn, onCredentialsRefreshed });

    expect(result.models.length).toBe(6);
    expect(refreshProviderCredentials).toHaveBeenCalledWith(
      "xai",
      expect.any(Object),
      expect.anything(),
    );
    expect(onCredentialsRefreshed).toHaveBeenCalledWith(expect.objectContaining({ accessToken: "new-token" }));
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn.mock.calls[1][1].headers.Authorization).toBe("Bearer new-token");
  });

  it("test_refresh_when_the_upstream_answers_403_retries_with_the_refreshed_token", async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ error: "forbidden" }, 403))
      .mockResolvedValueOnce(jsonResponse(SAMPLE_XAI_MODELS_PAYLOAD));
    refreshProviderCredentials.mockResolvedValue({ accessToken: "new-token" });

    const result = await resolveXaiModels({
      accessToken: "old-token",
      refreshToken: "refresh-token",
    }, { fetchFn });

    expect([fetchFn.mock.calls.length, result.models.length]).toEqual([2, 6]);
  });

  it("returns a warning and no models when the account is out of credits (402)", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse({ error: "insufficient credits" }, 402));
    const result = await resolveXaiModels({ apiKey: "xai-key" }, { fetchFn });
    expect(result.models).toEqual([]);
    expect(result.warning).toContain("402");
  });

  it("warns without fetching when no credential is present", async () => {
    const fetchFn = vi.fn();
    const result = await resolveXaiModels({}, { fetchFn });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(result.models).toEqual([]);
    expect(result.warning).toBeTruthy();
  });

  it("swallows network errors into a warning", async () => {
    const fetchFn = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    const result = await resolveXaiModels({ apiKey: "xai-key" }, { fetchFn });
    expect(result.models).toEqual([]);
    expect(result.warning).toBe("xAI model discovery failed: request failed");
  });
});

describe("mergeCuratedXaiModels", () => {
  const curated = [
    { id: "grok-4.7", name: "Grok 4.7", contextLength: 500000 },
    { id: "grok-imagine-image", kind: "image" },
    { id: "grok-imagine-video", kind: "video" },
    { id: "grok-voice-transcribe-2.0", kind: "stt" },
    { id: "grok-tts", kind: "tts" },
  ];

  it("fills the kinds the live catalog does not serve (stt/tts/media)", () => {
    const live = parseXaiModels(SAMPLE_XAI_MODELS_PAYLOAD);
    const merged = mergeCuratedXaiModels(live, curated);
    expect(merged.map((model) => model.id)).toEqual([
      "grok-4.7", "grok-4.3", "grok-4.20-0309-reasoning", "grok-4.20-multi-agent-0309",
      "grok-imagine-image", "grok-imagine-video-1.5",
      "grok-imagine-video", "grok-voice-transcribe-2.0", "grok-tts",
    ]);
  });

  it("keeps the live entry for ids both lists carry", () => {
    const live = [{ id: "grok-4.7", contextLength: 999999 }];
    const merged = mergeCuratedXaiModels(live, curated);
    expect(merged.find((model) => model.id === "grok-4.7").contextLength).toBe(999999);
  });

  it("drops a curated chat model xAI no longer lists", () => {
    const merged = mergeCuratedXaiModels([{ id: "grok-4.7" }], [
      { id: "grok-3" },
      { id: "grok-voice-transcribe-2.0", kind: "stt" },
    ]);
    expect(merged.map((model) => model.id)).toEqual(["grok-4.7", "grok-voice-transcribe-2.0"]);
  });
});

describe("resolveXaiModels warnings", () => {
  beforeEach(() => clearXaiModelCache());

  it("test_warning_when_upstream_refuses_carries_the_status_only", async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse({ error: "team acct-12345 is blocked" }, 403));
    const result = await resolveXaiModels({ apiKey: "xai-key" }, { fetchFn });
    expect(result.warning).toBe("xAI model discovery failed (403)");
  });

  it("test_warning_when_the_body_is_not_json_does_not_quote_it", async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response("<html>acct-12345</html>", { status: 200 }));
    const result = await resolveXaiModels({ apiKey: "xai-key" }, { fetchFn });
    expect(result.warning).toBe("xAI model discovery failed: invalid JSON in response");
  });
});

describe("resolveXaiModels cache", () => {
  const PAST_THE_TTL_MS = 5 * 60 * 1000 + 1;
  const catalog = () => vi.fn(async () => jsonResponse(SAMPLE_XAI_MODELS_PAYLOAD));

  beforeEach(() => clearXaiModelCache());
  afterEach(() => vi.useRealTimers());

  async function resolveTwice(fetchFn, { second = { apiKey: "xai-key" }, options = {}, advanceMs = 0 } = {}) {
    vi.useFakeTimers();
    await resolveXaiModels({ apiKey: "xai-key" }, { fetchFn });
    vi.advanceTimersByTime(advanceMs);
    return resolveXaiModels(second, { fetchFn, ...options });
  }

  it("test_second_listing_when_within_the_ttl_does_not_fetch_again", async () => {
    const fetchFn = catalog();
    const result = await resolveTwice(fetchFn);
    expect([fetchFn.mock.calls.length, result.models.length]).toEqual([1, 6]);
  });

  it.each([
    ["the ttl has passed", { advanceMs: PAST_THE_TTL_MS }],
    ["a refresh is forced", { options: { forceRefresh: true } }],
    ["the credential differs", { second: { apiKey: "other-key" } }],
  ])("test_second_listing_when_%s_fetches_again", async (_label, scenario) => {
    const fetchFn = catalog();
    await resolveTwice(fetchFn, scenario);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("test_failed_listing_when_repeated_is_not_cached", async () => {
    const fetchFn = vi.fn(async () => jsonResponse({}, 500));
    await resolveTwice(fetchFn);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("test_expired_entry_when_another_listing_is_cached_is_dropped", async () => {
    vi.useFakeTimers();
    const fetchFn = vi.fn(async () => jsonResponse(SAMPLE_XAI_MODELS_PAYLOAD));
    await resolveXaiModels({ apiKey: "first" }, { fetchFn });
    vi.advanceTimersByTime(PAST_THE_TTL_MS);
    await resolveXaiModels({ apiKey: "second" }, { fetchFn });
    expect(xaiModelCacheSize()).toBe(1);
  });
});

describe("resolveXaiModels error categories", () => {
  const SECRET_TEXT = "connect ECONNREFUSED 10.0.0.7:443 via http://user:pw@proxy";

  beforeEach(() => clearXaiModelCache());

  it.each([
    ["a transport failure", new Error(SECRET_TEXT), "request failed"],
    ["an abort", Object.assign(new Error(SECRET_TEXT), { name: "AbortError" }), "timed out"],
    ["a timeout", Object.assign(new Error(SECRET_TEXT), { name: "TimeoutError" }), "timed out"],
  ])("test_warning_when_%s_names_the_category_only", async (_label, error, category) => {
    const result = await resolveXaiModels({ apiKey: "xai-key" }, { fetchFn: vi.fn().mockRejectedValue(error) });
    expect(result.warning).toBe(`xAI model discovery failed: ${category}`);
  });

  it("test_log_when_saving_refreshed_credentials_fails_has_no_error_message", async () => {
    refreshProviderCredentials.mockResolvedValue({ accessToken: "new-token" });
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(jsonResponse({}, 401))
      .mockResolvedValueOnce(jsonResponse(SAMPLE_XAI_MODELS_PAYLOAD));
    const log = { warn: vi.fn() };
    await resolveXaiModels({ accessToken: "old", refreshToken: "rt" }, {
      fetchFn, log, onCredentialsRefreshed: vi.fn().mockRejectedValue(new TypeError(SECRET_TEXT)),
    });
    expect(log.warn.mock.calls).toEqual([["xAI credential persistence failed", { errorName: "TypeError" }]]);
  });
});
