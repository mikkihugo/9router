import { beforeEach, describe, expect, it, vi } from "vitest";

import { checkFallbackError } from "../../open-sse/services/accountFallback.js";
import { MAX_RATE_LIMIT_COOLDOWN_MS } from "../../open-sse/config/errorConfig.js";

const dbMocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  updateProviderConnection: vi.fn(),
}));

vi.mock("@/lib/localDb", () => dbMocks);
vi.mock("@/lib/network/connectionProxy", () => ({
  pickProxyPoolId: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
}));
vi.mock("@/shared/constants/providers.js", () => ({
  FREE_PROVIDERS: {},
  resolveProviderId: (provider) => provider,
}));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

const { markAccountUnavailable } = await import("../../src/sse/services/auth.js");

const PLAN_LIMIT_402 = '[402]: {"type":"error","error":{"type":"insufficient_balance_error","message":"The Token Plan usage limit has been reached. To avoid interruption, please upgrade your plan or buy credits."}}';
const PLAN_LIMIT_429 = '[429]: {"type":"error","error":{"type":"rate_limit_error","message":"Token Plan usage limit reached: Upgrade your Token Plan or purchase Credits for more usage. (2056)"}}';

beforeEach(() => {
  vi.clearAllMocks();
  dbMocks.getProviderConnections.mockResolvedValue([{ id: "mm-a", provider: "minimax", name: "mm-a", backoffLevel: 0 }]);
});

describe("MiniMax plan-limit classification", () => {
  it.each([
    ["402 balance wording", 402, PLAN_LIMIT_402],
    ["429 rate-limit wording", 429, PLAN_LIMIT_429],
  ])("locks the whole account for the cap on the %s", (_label, status, text) => {
    expect(checkFallbackError(status, text, 0, "minimax")).toMatchObject({
      shouldFallback: true,
      accountWide: true,
      cooldownMs: MAX_RATE_LIMIT_COOLDOWN_MS,
    });
  });

  it("applies to the MiniMax sign-in provider, which uses the same plan quota", () => {
    expect(checkFallbackError(429, PLAN_LIMIT_429, 0, "minimax-code-global").accountWide).toBe(true);
  });

  it("keeps an unrelated MiniMax 402 model-scoped", () => {
    expect(checkFallbackError(402, "Payment required", 0, "minimax").accountWide).toBeFalsy();
  });

  it("does not widen the same wording for another provider", () => {
    expect(checkFallbackError(429, PLAN_LIMIT_429, 0, "openai").accountWide).toBeFalsy();
  });
});

describe("Muse subscription key refusal", () => {
  const ATTESTATION_403 = '[403]: {"error":{"code":"client_attestation_denied","message":"Muse Code subscriptions cover requests from the Muse Code client only."}}';

  // Meta's client check refuses a subscription request intermittently — one
  // account served 2191 requests in a day and was refused 7 times. A 30-minute
  // account-wide lock turned one refusal into a 30-minute outage for every Muse
  // model and pushed the traffic onto the muse-cli connection, which cannot
  // serve tool requests at all.
  it("locks only the refused model, and only briefly", () => {
    const verdict = checkFallbackError(403, ATTESTATION_403, 0, "muse");

    expect(verdict.shouldFallback).toBe(true);
    expect(verdict.accountWide).toBeFalsy();
    expect(verdict.cooldownMs).toBeGreaterThan(0);
    expect(verdict.cooldownMs).toBeLessThanOrEqual(60 * 1000);
  });

  it("does not widen the same wording for another provider", () => {
    expect(checkFallbackError(403, ATTESTATION_403, 0, "openai").accountWide).toBeFalsy();
  });

  it("writes a per-model lock instead of the account-wide one", async () => {
    dbMocks.getProviderConnections.mockResolvedValue([
      { id: "muse-a", provider: "muse", name: "muse-a", backoffLevel: 0 },
    ]);

    await markAccountUnavailable("muse-a", 403, ATTESTATION_403, "muse", "muse-spark-1.3-contributor");

    const update = dbMocks.updateProviderConnection.mock.calls[0][1];
    expect(update).toHaveProperty("modelLock_muse-spark-1.3-contributor");
    expect(update).not.toHaveProperty("modelLock___all");
  });
});

describe("MiniMax plan-limit lock", () => {
  it("writes one account-wide lock instead of a lock for the failing model", async () => {
    await markAccountUnavailable("mm-a", 429, PLAN_LIMIT_429, "minimax", "MiniMax-M3.1-Flash");

    const update = dbMocks.updateProviderConnection.mock.calls[0][1];
    expect(update).toHaveProperty("modelLock___all");
    expect(update).not.toHaveProperty("modelLock_MiniMax-M3.1-Flash");
  });

  it("locks only the failing account and leaves the other account usable", async () => {
    dbMocks.getProviderConnections.mockResolvedValue([
      { id: "mm-a", provider: "minimax", name: "mm-a", backoffLevel: 0 },
      { id: "mm-b", provider: "minimax", name: "mm-b", backoffLevel: 0 },
    ]);

    await markAccountUnavailable("mm-a", 402, PLAN_LIMIT_402, "minimax", "MiniMax-M3.1-Flash");

    expect(dbMocks.updateProviderConnection).toHaveBeenCalledTimes(1);
    expect(dbMocks.updateProviderConnection.mock.calls[0][0]).toBe("mm-a");
  });

  it("keeps an ordinary MiniMax rate limit locked per model", async () => {
    await markAccountUnavailable("mm-a", 429, "rate limit exceeded", "minimax", "MiniMax-M3.1-Flash");

    const update = dbMocks.updateProviderConnection.mock.calls[0][1];
    expect(update).toHaveProperty("modelLock_MiniMax-M3.1-Flash");
    expect(update).not.toHaveProperty("modelLock___all");
  });
});
