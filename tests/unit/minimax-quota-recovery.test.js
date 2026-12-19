import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  updateProviderConnection: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  updateProviderConnection: mocks.updateProviderConnection,
}));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

const MODEL = "MiniMax-M3.1-Flash";
const LOCK_UNTIL = "2099-01-01T00:00:00.000Z";
const KEY = "mm_test_key";

function quotaPayload(weekly, fiveHour = null) {
  return {
    model_remains: [
      { model_name: "general", current_weekly_total_percent: weekly, current_5h_total_percent: fiveHour },
      { model_name: "video", current_weekly_total_percent: "100%", current_5h_total_percent: null },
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
    modelLock___all: LOCK_UNTIL,
    ...overrides,
  };
}

function stubQuota(payload, status = 200) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(payload), { status }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function loadModule() {
  vi.resetModules();
  return import("../../src/sse/services/minimaxQuotaRecovery.js");
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
});

describe("isMinimaxQuotaAvailable", () => {
  it.each([
    ["weekly window exhausted", quotaPayload("100%"), false],
    ["weekly window has room, no 5-hour window", quotaPayload("40%"), true],
    ["weekly has room, 5-hour window exhausted", quotaPayload("40%", "100%"), false],
    ["both windows have room", quotaPayload("40%", "20%"), true],
    ["error payload without quota rows", { base_resp: { status_code: 1004 } }, false],
    ["no general pool", { model_remains: [{ model_name: "video", current_weekly_total_percent: "0%" }] }, false],
    ["unparseable weekly value", quotaPayload("n/a"), false],
  ])("%s", async (_label, payload, expected) => {
    const { isMinimaxQuotaAvailable } = await loadModule();

    expect(isMinimaxQuotaAvailable(payload)).toBe(expected);
  });
});

describe("recoverMinimaxRateLimitLocks", () => {
  it("clears the account lock when the quota endpoint shows capacity", async () => {
    const fetchMock = stubQuota(quotaPayload("0%"));
    const { recoverMinimaxRateLimitLocks } = await loadModule();

    expect(await recoverMinimaxRateLimitLocks("minimax", MODEL)).toBe(true);
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith(
      "mm-1",
      expect.objectContaining({ testStatus: "active", modelLock___all: null }),
    );
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.minimax.io/backend/account/token_plan/remains_percent");
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe(`Bearer ${KEY}`);
  });

  it("keeps the lock while the quota endpoint still shows an exhausted plan", async () => {
    stubQuota(quotaPayload("100%"));
    const { recoverMinimaxRateLimitLocks } = await loadModule();

    expect(await recoverMinimaxRateLimitLocks("minimax", MODEL)).toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("keeps the lock when the quota endpoint cannot be read", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down"); }));
    const { recoverMinimaxRateLimitLocks } = await loadModule();

    expect(await recoverMinimaxRateLimitLocks("minimax", MODEL)).toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("probes a locked connection at most once per five minutes", async () => {
    const fetchMock = stubQuota(quotaPayload("100%"));
    const { recoverMinimaxRateLimitLocks } = await loadModule();

    await recoverMinimaxRateLimitLocks("minimax", MODEL);
    await recoverMinimaxRateLimitLocks("minimax", MODEL);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("ignores locks that did not come from a plan limit", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection({ errorCode: 401 })]);
    const fetchMock = stubQuota(quotaPayload("0%"));
    const { recoverMinimaxRateLimitLocks } = await loadModule();

    expect(await recoverMinimaxRateLimitLocks("minimax", MODEL)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does nothing for other providers", async () => {
    const fetchMock = stubQuota(quotaPayload("0%"));
    const { recoverMinimaxRateLimitLocks } = await loadModule();

    expect(await recoverMinimaxRateLimitLocks("openai", MODEL)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
