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

const { spawnMock, listModelsMock, closeMock, getProviderConnectionsMock, proxyAwareFetchMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  listModelsMock: vi.fn(),
  closeMock: vi.fn(),
  getProviderConnectionsMock: vi.fn(async () => []),
  proxyAwareFetchMock: vi.fn(),
}));

vi.mock("@muse-code/sdk", () => ({
  MuseClient: { spawn: spawnMock },
}));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: getProviderConnectionsMock,
  getCombos: vi.fn(async () => []),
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

const { getCapabilitiesForModel } = await import("../../open-sse/providers/capabilities.js");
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
});
