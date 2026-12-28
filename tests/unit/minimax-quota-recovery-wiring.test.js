import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  updateProviderConnection: vi.fn(),
  getSettings: vi.fn(),
}));

vi.mock("open-sse/index.js", () => ({}));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: mocks.updateProviderConnection,
  getSettings: mocks.getSettings,
  getProxyPools: vi.fn(),
  validateApiKey: vi.fn(),
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: vi.fn(async () => ({})),
  pickProxyPoolId: vi.fn(),
}));
vi.mock("@/shared/constants/providers.js", () => ({
  FREE_PROVIDERS: {},
  resolveProviderId: (provider) => provider,
}));
vi.mock("@/sse/services/antigravityQuota.js", () => ({
  getAntigravityQuotaCache: () => new Map(),
  getAntigravityModelQuota: () => null,
}));
vi.mock("open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (url, options) => globalThis.fetch(url, options),
}));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

// vi.resetModules() makes every test re-import auth.js and its graph; cold, that takes
// over vitest’s 10 s hook default on a loaded machine.
const AUTH_MODULE_IMPORT_TIMEOUT_MS = 60_000;
const MODEL = "MiniMax-M3.1-Flash";
const KEY = "mm_test_key";

const lockedConnection = {
  id: "mm-1",
  provider: "minimax",
  authType: "apikey",
  apiKey: KEY,
  isActive: true,
  priority: 1,
  testStatus: "unavailable",
  errorCode: 402,
  lastError: "[402]: The Token Plan usage limit has been reached.",
  modelLock___all: "2099-01-01T00:00:00.000Z",
};

describe("getProviderCredentials with a MiniMax plan-limit lock", () => {
  let cleared;
  let getProviderCredentials;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    cleared = false;
    mocks.getSettings.mockResolvedValue({ providerStrategies: {} });
    mocks.updateProviderConnection.mockImplementation(async () => { cleared = true; });
    mocks.getProviderConnections.mockImplementation(async () => [
      cleared ? { ...lockedConnection, modelLock___all: null } : lockedConnection,
    ]);
    // Importing auth.js replaces globalThis.fetch, so stub fetch only after it.
    ({ getProviderCredentials } = await import("../../src/sse/services/auth.js"));
  }, AUTH_MODULE_IMPORT_TIMEOUT_MS);

  it("serves the account again once the quota endpoint shows capacity", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      model_remains: [{ model_name: "general", current_weekly_used_percent: "0%", current_interval_used_percent: null }],
    }))));

    const credentials = await getProviderCredentials("minimax", null, MODEL);

    expect(credentials).toMatchObject({ apiKey: KEY });
    expect(credentials.allRateLimited).toBeUndefined();
  });

  it("keeps reporting the account as limited while the plan is exhausted", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      model_remains: [{ model_name: "general", current_weekly_used_percent: "100%", current_interval_used_percent: null }],
    }))));

    const credentials = await getProviderCredentials("minimax", null, MODEL);

    expect(credentials.allRateLimited).toBe(true);
  });
});
