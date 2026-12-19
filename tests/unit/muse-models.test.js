// Muse live model discovery: GET https://api.meta.ai/v1/models.
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MUSE_API_VERSION,
  MUSE_MODELS_URL,
  clearMuseModelCache,
  parseMuseModels,
  resolveMuseModels,
} from "../../open-sse/services/museModels.js";

// Ids as served by api.meta.ai/v1/models on 2026-12-19.
const LIVE_IDS = [
  "assetgen-nano-1.0", "assetgen-pro-1.0", "muse-ember-1.0", "muse-ember-1.1",
  "muse-image-1.0", "muse-image-2.0", "muse-realtime-voice-1.0", "muse-spark-1.1",
  "muse-spark-1.2", "muse-spark-1.2-contributor", "muse-spark-1.3", "muse-spark-1.3-contributor",
  "muse-video-2.0", "muse-voice-transcribe-1.0", "muse-wonder-1.0", "muse-wonder-1.0-contributor",
  "muse-wonder-full-1.0", "muse-wonder-full-1.0-contributor", "sam-3.1",
];
const CHAT_IDS = LIVE_IDS.filter((id) => /^muse-(spark|ember|wonder)/.test(id));
const liveBody = () => ({ object: "list", data: LIVE_IDS.map((id) => ({ id, object: "model", created: 0, owned_by: "meta" })) });
const okFetch = () => vi.fn(async () => Response.json(liveBody()));

beforeEach(() => clearMuseModelCache());

describe("parseMuseModels", () => {
  it("test_parse_when_catalog_mixes_kinds_lists_only_chat_families", () => {
    expect(parseMuseModels(liveBody()).map((m) => m.id)).toEqual(CHAT_IDS);
  });

  it("test_parse_when_entries_are_malformed_skips_them", () => {
    expect(parseMuseModels({ data: [null, "x", { id: 5 }, { id: "muse-spark-1.3" }, { id: "muse-spark-1.3" }] })).toHaveLength(1);
  });
});

describe("resolveMuseModels", () => {
  it("test_resolve_when_oauth_sends_bearer_and_version_header", async () => {
    const fetchFn = okFetch();
    await resolveMuseModels({ accessToken: "tok" }, { fetchFn });
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe(MUSE_MODELS_URL);
    expect(init.headers).toMatchObject({ Authorization: "Bearer tok", "x-api-version": MUSE_API_VERSION });
  });

  it("test_resolve_when_api_key_omits_version_header", async () => {
    const fetchFn = okFetch();
    await resolveMuseModels({ apiKey: "key" }, { fetchFn });
    expect(fetchFn.mock.calls[0][1].headers["x-api-version"]).toBeUndefined();
  });

  it("test_resolve_when_catalog_is_live_returns_chat_models_with_capabilities", async () => {
    const { models } = await resolveMuseModels({ accessToken: "tok" }, { fetchFn: okFetch() });
    expect(models.map((m) => m.id)).toEqual(CHAT_IDS);
    expect(models.find((m) => m.id === "muse-spark-1.3").capabilities.reasoning).toBe(true);
  });

  it("test_resolve_when_status_is_401_returns_warning_without_throwing", async () => {
    const fetchFn = vi.fn(async () => new Response("account detail", { status: 401 }));
    const result = await resolveMuseModels({ accessToken: "tok" }, { fetchFn });
    expect(result).toEqual({ models: [], warning: "Muse model discovery failed (401)" });
  });

  it("test_resolve_when_request_throws_returns_category_only", async () => {
    const fetchFn = vi.fn(async () => { throw new Error("secret proxy url"); });
    const { warning } = await resolveMuseModels({ accessToken: "tok" }, { fetchFn });
    expect(warning).toBe("Muse model discovery failed: request failed");
  });

  it("test_resolve_when_token_is_missing_does_not_fetch", async () => {
    const fetchFn = okFetch();
    const { warning } = await resolveMuseModels({}, { fetchFn });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(warning).toMatch(/missing/);
  });

  it("test_resolve_when_listing_failed_does_not_fetch_again_within_cooldown", async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 503 }));
    await resolveMuseModels({ accessToken: "tok" }, { fetchFn });
    await resolveMuseModels({ accessToken: "tok" }, { fetchFn });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("test_resolve_when_caller_aborted_fetches_again_next_time", async () => {
    const controller = new AbortController();
    const fetchFn = vi.fn(async () => { controller.abort(); throw new DOMException("aborted", "AbortError"); });
    const retryFetch = okFetch();
    await resolveMuseModels({ accessToken: "tok" }, { fetchFn, signal: controller.signal });
    await resolveMuseModels({ accessToken: "tok" }, { fetchFn: retryFetch });
    expect(retryFetch).toHaveBeenCalledTimes(1);
  });

  it("test_resolve_when_force_refresh_after_failure_fetches_again", async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 503 }));
    await resolveMuseModels({ accessToken: "tok" }, { fetchFn });
    await resolveMuseModels({ accessToken: "tok" }, { fetchFn, forceRefresh: true });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("test_resolve_when_called_twice_serves_the_second_from_cache", async () => {
    const fetchFn = okFetch();
    await resolveMuseModels({ accessToken: "tok" }, { fetchFn });
    await resolveMuseModels({ accessToken: "tok" }, { fetchFn });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});
