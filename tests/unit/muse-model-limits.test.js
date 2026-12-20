// Token limits for the Muse (Meta Model API / Muse Code) reasoning lineup.
// Evidence: the Muse Code CLI catalog
// (~/.local/share/muse/model-catalog/6d657461__p746268.json, .rows[]) lists
// every Wonder, Ember and Spark reasoning row (plain and -contributor) at
// context_limit 1007997 / output_limit 128000. muse-spark-1.1 is absent from
// that CLI catalog but is on Meta's pay-as-you-go pricing page with the same
// limits. Meta's HTTP GET /v1/models returns only {id, object, created,
// owned_by}, so the static table must supply those limits when the live HTTP
// or SDK listing does not.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawnMock, listModelsMock, closeMock, getProviderConnectionsMock, getCombosMock, proxyAwareFetchMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  listModelsMock: vi.fn(),
  closeMock: vi.fn(),
  getProviderConnectionsMock: vi.fn(async () => []),
  getCombosMock: vi.fn(async () => []),
  proxyAwareFetchMock: vi.fn(),
}));

vi.mock("@muse-code/sdk", () => ({
  MuseClient: { spawn: spawnMock },
}));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: getProviderConnectionsMock,
  getCombos: getCombosMock,
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
}));
vi.mock("@/lib/disabledModelsDb", () => ({
  getDisabledModels: vi.fn(async () => ({})),
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: vi.fn(async () => ({ source: "none" })),
}));
vi.mock("../../open-sse/utils/proxyFetch.js", async (importOriginal) => ({
  ...(await importOriginal()),
  proxyAwareFetch: proxyAwareFetchMock,
}));

const {
  getCapabilitiesForModel,
  isMuseReasoningModel,
  setCatalogSource,
  setCustomCapsSource,
} = await import("../../open-sse/providers/capabilities.js");
const { getThinkingLevels } = await import("../../open-sse/providers/thinkingLevels.js");
const { build: buildCatalog, PROVIDER_ALIASES } = await import("../../src/lib/modelCatalog/sync.js");
const { MUSE_MODELS_URL, clearMuseModelCache, resolveMuseModels } = await import("../../open-sse/services/museModels.js");
const { clearMuseCliModelCache, resolveMuseCliModels } = await import("../../open-sse/services/museCliModels.js");
const { resetMuseCliHostForTests } = await import("../../open-sse/services/museCliHost.js");
const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");

const MUSE_REASONING_IDS = [
  "muse-wonder-1.0",
  "muse-wonder-1.0-contributor",
  "muse-wonder-full-1.0",
  "muse-wonder-full-1.0-contributor",
  "muse-ember-1.1",
  "muse-ember-1.0",
  "muse-spark-1.3",
  "muse-spark-1.3-contributor",
  "muse-spark-1.2",
  "muse-spark-1.2-contributor",
  "muse-spark-1.1",
];
const STATIC_MUSE_IDS = MUSE_REASONING_IDS.filter((id) => !id.startsWith("muse-wonder") && id !== "muse-ember-1.0");
const EXPECTED_LIMITS = { contextWindow: 1007997, maxOutput: 128000 };
const EXPECTED_PUBLISHED_LIMITS = {
  context_length: 1007997,
  max_completion_tokens: 128000,
  top_provider: { context_length: 1007997, max_completion_tokens: 128000 },
  capabilities: expect.objectContaining(EXPECTED_LIMITS),
};
const museHttpConnection = () => ({ id: "conn-muse-http", provider: "muse", apiKey: "fixture-key", isActive: true });
const museCliConnection = () => ({
  id: "conn-muse-cli",
  provider: "muse",
  isActive: true,
  providerSpecificData: { authMode: "muse-cli" },
});
const liveListingBody = () => ({
  object: "list",
  data: MUSE_REASONING_IDS.map((id) => ({ id, object: "model", created: 0, owned_by: "meta" })),
});
const sdkRow = (modelId, limits = {}) => ({ modelId, displayLabel: modelId, ...limits });

beforeEach(async () => {
  vi.clearAllMocks();
  clearMuseModelCache();
  clearMuseCliModelCache();
  await resetMuseCliHostForTests();
  getProviderConnectionsMock.mockResolvedValue([]);
  getCombosMock.mockResolvedValue([]);
  proxyAwareFetchMock.mockImplementation(async () => Response.json(liveListingBody()));
  listModelsMock.mockResolvedValue({
    models: MUSE_REASONING_IDS.map((id) => sdkRow(id, { contextLimit: 1007997, outputLimit: 128000 })),
  });
  spawnMock.mockResolvedValue({
    startSession: vi.fn(),
    listModels: listModelsMock,
    close: closeMock,
  });
});

afterEach(() => {
  setCatalogSource(null);
  setCustomCapsSource(null);
  vi.restoreAllMocks();
});

describe("Muse reasoning token limits", () => {
  it("test_capabilities_when_muse_reasoning_ids_resolve_cli_catalog_limits", () => {
    for (const id of MUSE_REASONING_IDS) {
      expect(getCapabilitiesForModel("muse", id)).toMatchObject({
        vision: true,
        reasoning: true,
        thinkingFormat: "openai",
        ...EXPECTED_LIMITS,
      });
    }
  });

  it("test_capabilities_when_contributor_and_plain_ids_compared_resolve_same_limits", () => {
    for (const id of ["muse-wonder-1.0", "muse-wonder-full-1.0", "muse-spark-1.3", "muse-spark-1.2"]) {
      const plain = getCapabilitiesForModel("muse", id);
      const contributor = getCapabilitiesForModel("muse", `${id}-contributor`);
      expect({ plain, contributor }).toEqual({
        plain: expect.objectContaining(EXPECTED_LIMITS),
        contributor: expect.objectContaining(EXPECTED_LIMITS),
      });
    }
  });

  it("test_resolve_muse_models_when_http_listing_has_no_limits_uses_cli_catalog_fallback", async () => {
    const { models, warning } = await resolveMuseModels({ apiKey: "fixture-key" }, { fetchFn: proxyAwareFetchMock });
    expect(warning).toBeUndefined();
    for (const id of MUSE_REASONING_IDS) {
      expect(models.find((model) => model.id === id)?.capabilities).toMatchObject(EXPECTED_LIMITS);
    }
  });

  it("test_v1_models_when_http_listing_succeeds_publishes_cli_catalog_limits", async () => {
    getProviderConnectionsMock.mockResolvedValue([museHttpConnection()]);
    const published = await buildModelsList(["llm"]);
    expect(proxyAwareFetchMock.mock.calls[0][0]).toBe(MUSE_MODELS_URL);
    for (const id of MUSE_REASONING_IDS) {
      expect(published.find((model) => model.id === `muse/${id}`)).toMatchObject(EXPECTED_PUBLISHED_LIMITS);
    }
  });

  it("test_v1_models_when_http_listing_fails_publishes_static_spark_limits_including_spark_1_1", async () => {
    proxyAwareFetchMock.mockResolvedValue(new Response(null, { status: 401 }));
    getProviderConnectionsMock.mockResolvedValue([museHttpConnection()]);
    const published = await buildModelsList(["llm"]);
    for (const id of STATIC_MUSE_IDS) {
      expect(published.find((model) => model.id === `muse/${id}`)).toMatchObject(EXPECTED_PUBLISHED_LIMITS);
    }
  });

  it("test_v1_models_when_muse_cli_sdk_reports_catalog_limits_agrees_with_http_listing", async () => {
    const httpModels = await resolveMuseModels({ apiKey: "fixture-key" }, { fetchFn: proxyAwareFetchMock });
    getProviderConnectionsMock.mockResolvedValue([museCliConnection()]);
    const cliLive = await resolveMuseCliModels();
    const published = await buildModelsList(["llm"]);
    for (const id of MUSE_REASONING_IDS) {
      const httpEntry = httpModels.models.find((model) => model.id === id);
      const cliEntry = published.find((model) => model.id === `muse/${id}`);
      expect(cliLive.models.find((model) => model.id === id)?.capabilities).toMatchObject(EXPECTED_LIMITS);
      expect(cliEntry).toMatchObject(EXPECTED_PUBLISHED_LIMITS);
      expect({
        contextWindow: cliEntry?.capabilities.contextWindow,
        maxOutput: cliEntry?.capabilities.maxOutput,
      }).toEqual({
        contextWindow: httpEntry.capabilities.contextWindow,
        maxOutput: httpEntry.capabilities.maxOutput,
      });
    }
  });

  it("test_v1_models_when_muse_cli_sdk_omits_limits_uses_static_fallback", async () => {
    listModelsMock.mockResolvedValue({ models: [sdkRow("muse-wonder-1.0-contributor")] });
    getProviderConnectionsMock.mockResolvedValue([museCliConnection()]);
    const published = await buildModelsList(["llm"]);
    expect(published.find((model) => model.id === "muse/muse-wonder-1.0-contributor")).toMatchObject(EXPECTED_PUBLISHED_LIMITS);
  });

  it("test_resolve_muse_cli_models_when_sdk_reports_different_limits_prefers_live_sdk_values", async () => {
    listModelsMock.mockResolvedValue({ models: [sdkRow("muse-spark-1.3", { contextLimit: 500000, outputLimit: 64000 })] });
    getProviderConnectionsMock.mockResolvedValue([museCliConnection()]);
    const live = await resolveMuseCliModels();
    const published = await buildModelsList(["llm"]);
    expect(live.models[0]).toMatchObject({
      contextLength: 500000,
      maxOutputTokens: 64000,
      capabilities: expect.objectContaining({ contextWindow: 500000, maxOutput: 64000 }),
    });
    expect(published.find((model) => model.id === "muse/muse-spark-1.3")).toMatchObject({
      context_length: 500000,
      max_completion_tokens: 64000,
    });
  });

  it("test_capabilities_when_opencode_serves_muse_spark_keeps_models_dev_limits", () => {
    const opencodeLimits = { contextWindow: 1048576, maxOutput: 131072 };
    expect(getCapabilitiesForModel("opencode-go", "muse-spark-1.3-contributor")).toMatchObject(opencodeLimits);
    expect(getCapabilitiesForModel("opencode", "muse-spark-1.3-contributor-free")).toMatchObject(opencodeLimits);
  });

  it("test_capabilities_when_muse_catalog_limits_synced_keeps_cli_limits_and_applies_modalities", () => {
    const syncedLimits = { contextWindow: 1048576, maxOutput: 524288 };
    setCatalogSource({
      getModalities: () => ({ pdf: true }),
      getLimits: (provider, model) => (provider === "muse" && model === "muse-ember-1.1" ? syncedLimits : null),
    });
    try {
      expect(getCapabilitiesForModel("muse", "muse-ember-1.1")).toMatchObject({
        ...EXPECTED_LIMITS,
        pdf: true,
      });
      expect(getCapabilitiesForModel("muse", "muse-spark-1.3")).toMatchObject(EXPECTED_LIMITS);
    } finally {
      setCatalogSource(null);
    }
  });

  it("test_capabilities_when_muse_custom_caps_declared_applies_refine_overlay", () => {
    setCustomCapsSource({
      getDeclaredCaps: (provider, model) => (provider === "muse" && model === "muse-wonder-1.0" ? { search: true } : null),
    });
    try {
      expect(getCapabilitiesForModel("muse", "muse-wonder-1.0")).toMatchObject({ search: true, ...EXPECTED_LIMITS });
      expect(getCapabilitiesForModel("muse", "muse-spark-1.3").search).toBe(false);
    } finally {
      setCustomCapsSource(null);
    }
  });

  it("test_thinking_levels_when_muse_models_queried_matches_cli_catalog_variants", async () => {
    // Verified read-only on 2026-12-20 via the Muse Code CLI catalog
    // (`reasoning_effort_variants`) and `muse model-profile show <model>`:
    // Wonder, Ember and Spark 1.3 declare minimal..max; Spark 1.2 (and 1.1,
    // which resolves the same CLI profile) stops at xhigh. "none" stays first
    // as the gateway's omit-reasoning selector.
    const maxTiers = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
    const xhighTiers = ["none", "minimal", "low", "medium", "high", "xhigh"];
    const expectedById = {
      "muse-wonder-1.0": maxTiers,
      "muse-wonder-1.0-contributor": maxTiers,
      "muse-wonder-full-1.0": maxTiers,
      "muse-wonder-full-1.0-contributor": maxTiers,
      "muse-ember-1.1": maxTiers,
      "muse-ember-1.0": maxTiers,
      "muse-spark-1.3": maxTiers,
      "muse-spark-1.3-contributor": maxTiers,
      "muse-spark-1.2": xhighTiers,
      "muse-spark-1.2-contributor": xhighTiers,
      "muse-spark-1.1": xhighTiers,
    };
    for (const [id, levels] of Object.entries(expectedById)) {
      expect(getThinkingLevels("muse", id)).toEqual(levels);
    }
    expect(getThinkingLevels("opencode-go", "muse-spark-1.3-contributor")).toEqual(xhighTiers);

    getProviderConnectionsMock.mockResolvedValue([museHttpConnection()]);
    const published = await buildModelsList(["llm"]);
    expect(published.find((model) => model.id === "muse/muse-wonder-1.0")?.thinking_levels).toEqual(maxTiers);
    expect(published.find((model) => model.id === "muse/muse-spark-1.2")?.thinking_levels).toEqual(xhighTiers);
  });

  it("test_thinking_levels_when_unknown_muse_model_queried_defaults_to_xhigh_without_max", () => {
    const xhighTiers = ["none", "minimal", "low", "medium", "high", "xhigh"];
    expect(getThinkingLevels("muse", "muse-wonder-2.0")).toEqual(xhighTiers);
    expect(getThinkingLevels("muse", "muse-wonder-2.0-contributor")).toEqual(xhighTiers);
    expect(getThinkingLevels("muse", "muse-spark-1.4")).toEqual(xhighTiers);
    expect(getThinkingLevels("muse", "muse-ember-2.0")).toEqual(xhighTiers);
    for (const id of ["muse-spark-1.30", "muse-wonder-1.0-mini", "muse-ember-1.10"]) {
      expect(getThinkingLevels("muse", id)).toEqual(xhighTiers);
    }
    for (const id of ["muse-wonder-1.0-contributor", "muse-wonder-full-1.0", "muse-ember-1.1", "muse-spark-1.3-contributor", "muse-spark-1.3-contributor(xhigh)"]) {
      expect(getThinkingLevels("muse", id)).toContain("max");
    }
  });

  it("test_capabilities_when_muse_aliased_to_meta_in_sync_keeps_cli_catalog_limits", () => {
    // Simulate a future muse -> meta PROVIDER_ALIASES entry syncing models.dev:
    // sync.js files the meta limit delta under the local "muse" provider id, and
    // the 2-arg production lookup must still keep the CLI-verified limits.
    PROVIDER_ALIASES.muse = "meta";
    let synced;
    try {
      synced = buildCatalog({
        meta: {
          models: {
            "muse-ember-1.1": {
              modalities: { input: ["text", "image"] },
              limit: { context: 1048576, output: 524288 },
            },
          },
        },
      }, [{
        provider: "muse",
        model: "muse-ember-1.1",
        current: { contextWindow: 1007997, maxOutput: 128000 },
      }]);
    } finally {
      delete PROVIDER_ALIASES.muse;
    }
    expect(synced.providers.muse?.["muse-ember-1.1"]).toEqual({ maxOutput: 524288 });

    setCatalogSource({
      getModalities: () => null,
      getLimits: (provider, model) => synced.providers[provider]?.[model] || null,
    });
    try {
      expect(getCapabilitiesForModel("muse", "muse-ember-1.1")).toMatchObject(EXPECTED_LIMITS);
    } finally {
      setCatalogSource(null);
    }
  });

  it("test_is_muse_reasoning_model_when_non_reasoning_or_lookalike_ids_rejected", () => {
    const nonReasoningIds = [
      "muse-image-1.0",
      "muse-image-2.0",
      "assetgen-nano-1.0",
      "assetgen-pro-1.0",
      "muse-video-1.0",
      "muse-video-2.0",
      "muse-glimmer-30b",
      "notmuse-spark-1.3",
      "muse-sparkx",
    ];
    for (const id of nonReasoningIds) {
      expect(isMuseReasoningModel(id)).toBe(false);
      expect(getCapabilitiesForModel("muse", id).contextWindow).not.toBe(EXPECTED_LIMITS.contextWindow);
    }
  });

  it("test_v1_models_when_combo_mixes_muse_and_ocg_spark_uses_minimum_limits", async () => {
    getProviderConnectionsMock.mockResolvedValue([
      museHttpConnection(),
      {
        id: "conn-ocg",
        provider: "opencode-go",
        apiKey: "fixture-ocg",
        isActive: true,
        providerSpecificData: { enabledModels: ["muse-spark-1.3-contributor"] },
      },
    ]);
    getCombosMock.mockResolvedValue([{
      name: "muse-plus-ocg",
      models: ["muse/muse-wonder-1.0", "ocg/muse-spark-1.3-contributor"],
    }]);
    const published = await buildModelsList(["llm"]);
    expect(published.find((model) => model.id === "muse-plus-ocg")).toMatchObject({
      context_length: 1007997,
      max_completion_tokens: 128000,
      top_provider: { context_length: 1007997, max_completion_tokens: 128000 },
      capabilities: expect.objectContaining(EXPECTED_LIMITS),
    });
  });
});
