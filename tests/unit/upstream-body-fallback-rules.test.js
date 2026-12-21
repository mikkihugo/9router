// A body-too-large 502 is a property of this request/upstream response, not the
// credential. Before the request-scoped rule it fell into checkFallbackError's
// default branch (fallback + 30 s cooldown), locking a healthy account and
// making every other account download the same oversized body again.
import { beforeEach, describe, expect, it, vi } from "vitest";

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

const { checkFallbackError } = await import("../../open-sse/services/accountFallback.js");
const { markAccountUnavailable } = await import("../../src/sse/services/auth.js");
const { UPSTREAM_BODY_TOO_LARGE_MESSAGE } = await import("../../open-sse/utils/upstreamBodyLimit.js");

beforeEach(() => {
  vi.clearAllMocks();
  dbMocks.getProviderConnections.mockResolvedValue([
    { id: "acct-a", provider: "openai", name: "acct-a", backoffLevel: 0 },
  ]);
});

describe("body-too-large 502 is request-scoped", () => {
  it("checkFallbackError does not fall back or cool the account", () => {
    expect(checkFallbackError(502, UPSTREAM_BODY_TOO_LARGE_MESSAGE, 0, "openai")).toEqual({
      shouldFallback: false,
      cooldownMs: 0,
      requestScoped: true,
    });
  });

  it("markAccountUnavailable writes no lock, so the next request is not blocked", async () => {
    const result = await markAccountUnavailable("acct-a", 502, UPSTREAM_BODY_TOO_LARGE_MESSAGE, "openai", "model-a");

    expect(result).toEqual({ shouldFallback: false, cooldownMs: 0 });
    expect(dbMocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("still cools an unmatched 502 (the default branch is intact)", () => {
    const result = checkFallbackError(502, "upstream exploded", 0, "openai");
    expect(result.shouldFallback).toBe(true);
    expect(result.cooldownMs).toBeGreaterThan(0);
  });
});
