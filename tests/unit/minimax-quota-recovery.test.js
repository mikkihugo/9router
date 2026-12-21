import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  updateProviderConnection: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
  proxyAwareFetch: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  updateProviderConnection: mocks.updateProviderConnection,
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig,
}));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: mocks.proxyAwareFetch }));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

const MODEL = "MiniMax-M3.1-Flash";
const LOCK_UNTIL = "2099-01-01T00:00:00.000Z";
const KEY = "mm_test_key";
const QUOTA_URL = "https://api.minimax.io/backend/account/token_plan/remains_percent";

// Shape documented by MiniMax: *_total_percent is the size of the quota, *_used_percent is the use.
function quotaPayload(weeklyUsed, intervalUsed = null) {
  return {
    model_remains: [
      {
        model_name: "general",
        current_weekly_total_percent: "100%",
        current_weekly_used_percent: weeklyUsed,
        current_interval_total_percent: "100%",
        current_interval_used_percent: intervalUsed,
      },
      { model_name: "video", current_weekly_total_percent: "100%", current_weekly_used_percent: "100%" },
    ],
  };
}

function lockedConnection(overrides = {}) {
  return {
    id: "mm-1",
    provider: "minimax",
    authType: "apikey",
    apiKey: KEY,
    isActive: true,
    testStatus: "unavailable",
    errorCode: 429,
    lastErrorAt: "2026-12-19T10:00:00.000Z",
    lastError: "[429]: Token Plan usage limit reached: Upgrade your Token Plan (2056)",
    modelLock___all: LOCK_UNTIL,
    ...overrides,
  };
}

function stubQuota(payload, status = 200) {
  mocks.proxyAwareFetch.mockImplementation(async () => new Response(JSON.stringify(payload), { status }));
}

async function loadModule() {
  vi.resetModules();
  return import("../../src/sse/services/minimaxQuotaRecovery.js");
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
  mocks.resolveConnectionProxyConfig.mockResolvedValue({});
});

describe("isMinimaxQuotaAvailable", () => {
  it.each([
    ["weekly window used up", quotaPayload("100%"), false],
    ["weekly window has room, no interval window", quotaPayload("19%"), true],
    ["weekly has room, interval window used up", quotaPayload("19%", "100%"), false],
    ["both windows have room", quotaPayload("19%", "20%"), true],
    ["fresh window after a reset", quotaPayload("0%", "0%"), true],
    ["error payload without quota rows", { base_resp: { status_code: 1004 } }, false],
    ["no general pool", { model_remains: [{ model_name: "video", current_weekly_used_percent: "0%" }] }, false],
    ["unparseable weekly value", quotaPayload("n/a"), false],
    ["only the total field is present", { model_remains: [{ model_name: "general", current_weekly_total_percent: "100%" }] }, false],
  ])("%s", async (_label, payload, expected) => {
    const { isMinimaxQuotaAvailable } = await loadModule();

    expect(isMinimaxQuotaAvailable(payload)).toBe(expected);
  });
});

describe("recoverMinimaxRateLimitLocks", () => {
  it("clears only the account lock when the quota endpoint shows capacity", async () => {
    stubQuota(quotaPayload("0%"));
    const { recoverMinimaxRateLimitLocks } = await loadModule();

    expect(await recoverMinimaxRateLimitLocks("minimax", MODEL)).toBe(true);
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("mm-1", { modelLock___all: null });
    expect(mocks.proxyAwareFetch.mock.calls[0][0]).toBe(QUOTA_URL);
    expect(mocks.proxyAwareFetch.mock.calls[0][1].headers.Authorization).toBe(`Bearer ${KEY}`);
  });

  it("leaves model locks and health state of unrelated failures alone", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      lockedConnection({ "modelLock_MiniMax-M4": LOCK_UNTIL }),
    ]);
    stubQuota(quotaPayload("0%"));
    const { recoverMinimaxRateLimitLocks } = await loadModule();

    await recoverMinimaxRateLimitLocks("minimax", MODEL);

    const update = mocks.updateProviderConnection.mock.calls[0][1];
    expect(update).not.toHaveProperty("modelLock_MiniMax-M4");
    expect(update).not.toHaveProperty("testStatus");
  });

  it("does not probe a connection that only has a per-model lock", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      lockedConnection({ modelLock___all: undefined, [`modelLock_${MODEL}`]: LOCK_UNTIL }),
    ]);
    stubQuota(quotaPayload("0%"));
    const { recoverMinimaxRateLimitLocks } = await loadModule();

    expect(await recoverMinimaxRateLimitLocks("minimax", MODEL)).toBe(false);
    expect(mocks.proxyAwareFetch).not.toHaveBeenCalled();
  });

  it("does not probe an account-wide lock that came from another failure", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      lockedConnection({ errorCode: 500, lastError: "[500]: upstream exploded" }),
    ]);
    stubQuota(quotaPayload("0%"));
    const { recoverMinimaxRateLimitLocks } = await loadModule();

    expect(await recoverMinimaxRateLimitLocks("minimax", MODEL)).toBe(false);
    expect(mocks.proxyAwareFetch).not.toHaveBeenCalled();
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("keeps a lock that a newer plan-limit error replaced while the probe was in flight", async () => {
    const newer = lockedConnection({ modelLock___all: "2099-02-02T00:00:00.000Z", lastErrorAt: "2026-12-19T10:05:00.000Z" });
    mocks.getProviderConnections.mockResolvedValueOnce([lockedConnection()]).mockResolvedValue([newer]);
    stubQuota(quotaPayload("0%"));
    const { recoverMinimaxRateLimitLocks } = await loadModule();

    expect(await recoverMinimaxRateLimitLocks("minimax", MODEL)).toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("sends the probe through the connection's proxy settings, strict mode included", async () => {
    mocks.resolveConnectionProxyConfig.mockResolvedValue({
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://proxy.internal:3128",
      strictProxy: true,
    });
    stubQuota(quotaPayload("0%"));
    const { recoverMinimaxRateLimitLocks } = await loadModule();

    await recoverMinimaxRateLimitLocks("minimax", MODEL);

    expect(mocks.proxyAwareFetch.mock.calls[0][2]).toMatchObject({
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://proxy.internal:3128",
      strictProxy: true,
    });
  });

  it("passes the proxy pool id so a strict pool that resolves to nothing refuses to go direct", async () => {
    mocks.resolveConnectionProxyConfig.mockResolvedValue({ source: "none", strictProxy: true, proxyPoolId: "pool-1" });
    stubQuota(quotaPayload("0%"));
    const { recoverMinimaxRateLimitLocks } = await loadModule();

    await recoverMinimaxRateLimitLocks("minimax", MODEL);

    expect(mocks.proxyAwareFetch.mock.calls[0][2]).toMatchObject({ proxyPoolId: "pool-1", strictProxy: true });
  });

  it("skips the probe and keeps the lock when the proxy settings cannot be read", async () => {
    mocks.resolveConnectionProxyConfig.mockResolvedValue({ source: "error", strictProxy: true });
    stubQuota(quotaPayload("0%"));
    const { recoverMinimaxRateLimitLocks } = await loadModule();

    expect(await recoverMinimaxRateLimitLocks("minimax", MODEL)).toBe(false);
    expect(mocks.proxyAwareFetch).not.toHaveBeenCalled();
  });

  it("keeps the lock while the quota endpoint still shows a used-up plan", async () => {
    stubQuota(quotaPayload("100%"));
    const { recoverMinimaxRateLimitLocks } = await loadModule();

    expect(await recoverMinimaxRateLimitLocks("minimax", MODEL)).toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("keeps the lock when the quota endpoint cannot be read", async () => {
    mocks.proxyAwareFetch.mockRejectedValue(new Error("network down"));
    const { recoverMinimaxRateLimitLocks } = await loadModule();

    expect(await recoverMinimaxRateLimitLocks("minimax", MODEL)).toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("probes a locked connection at most once per five minutes", async () => {
    stubQuota(quotaPayload("100%"));
    const { recoverMinimaxRateLimitLocks } = await loadModule();

    await recoverMinimaxRateLimitLocks("minimax", MODEL);
    await recoverMinimaxRateLimitLocks("minimax", MODEL);

    expect(mocks.proxyAwareFetch).toHaveBeenCalledTimes(1);
  });

  it("does nothing for other providers", async () => {
    stubQuota(quotaPayload("0%"));
    const { recoverMinimaxRateLimitLocks } = await loadModule();

    expect(await recoverMinimaxRateLimitLocks("openai", MODEL)).toBe(false);
    expect(mocks.proxyAwareFetch).not.toHaveBeenCalled();
  });

  // MiniMax Code OAuth connections read M Plan windows from
  // {platform}/v1/api/openplatform/coding_plan/remains with X-Group-Id from the
  // signed membership API (open-sse/services/minimaxCodeUsage.js), NOT from the
  // Token Plan API-key endpoint api.minimax.io/backend/account/token_plan/remains_percent.
  // Lease connections also hold no accessToken at all. Probing them here would
  // send an OAuth bearer token to the wrong host/contract.
  it.each([
    // Non-null apiKey isolates the providerId guard: dropping only
    // `providerId !== "minimax"` would probe and clear these locks.
    ["minimax-code", "mcode-access-cn", "mcode-stored-key-cn"],
    ["minimax-code-global", "mcode-access-global", "mcode-stored-key-global"],
    // Null apiKey + OAuth token also pins the credential guard.
    ["minimax-code", "mcode-access-cn", null],
    ["minimax-code", null, null],
  ])("keeps %s (apiKey=%s) out of Token Plan quota recovery", async (providerId, accessToken, apiKey) => {
    mocks.getProviderConnections.mockResolvedValue([
      lockedConnection({
        provider: providerId,
        authType: "oauth",
        apiKey,
        accessToken,
        refreshToken: "mcode-refresh",
      }),
    ]);
    stubQuota(quotaPayload("0%"));
    const { recoverMinimaxRateLimitLocks } = await loadModule();

    expect(await recoverMinimaxRateLimitLocks(providerId, MODEL)).toBe(false);
    expect(mocks.proxyAwareFetch).not.toHaveBeenCalled();
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("logs only the failure category when a probe error contains proxy userinfo", async () => {
    const { debug } = await import("../../src/sse/utils/logger.js");
    mocks.proxyAwareFetch.mockRejectedValue(
      new Error("connect ECONNREFUSED http://alice:s3cr3t-probe-pass@proxy.internal:3128")
    );
    const { recoverMinimaxRateLimitLocks } = await loadModule();

    expect(await recoverMinimaxRateLimitLocks("minimax", MODEL)).toBe(false);

    const logged = debug.mock.calls.map((args) => args.join(" ")).join("\n");
    expect(logged).not.toContain("s3cr3t-probe-pass");
    expect(logged).not.toContain("alice");
    expect(logged).toContain("request failed");
  });

  it("logs only the failure category when the outer recovery read fails with proxy userinfo", async () => {
    const { debug } = await import("../../src/sse/utils/logger.js");
    mocks.getProviderConnections.mockRejectedValue(
      new Error("read failed via http://bob:outer-secret-pass@proxy.internal:8080")
    );
    const { recoverMinimaxRateLimitLocks } = await loadModule();

    expect(await recoverMinimaxRateLimitLocks("minimax", MODEL)).toBe(false);

    const logged = debug.mock.calls.map((args) => args.join(" ")).join("\n");
    expect(logged).not.toContain("outer-secret-pass");
    expect(logged).not.toContain("bob");
    expect(logged).toContain("request failed");
  });
});
