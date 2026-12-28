// A body-too-large 502 must be request-scoped, but never because an upstream
// error body contains the phrase: upstream-controlled text cannot decide the
// fallback classification. The decision comes from a structured code our own
// error results attach.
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
const { createErrorResult } = await import("../../open-sse/utils/error.js");
const {
  REQUEST_ERROR_CODE_HEADER,
  UPSTREAM_BODY_TOO_LARGE_CODE,
  UPSTREAM_BODY_TOO_LARGE_MESSAGE,
  UPSTREAM_BODY_READ_FAILED_MESSAGE,
  getRequestErrorCode,
} = await import("../../open-sse/utils/upstreamBodyLimit.js");

const PHRASE = UPSTREAM_BODY_TOO_LARGE_MESSAGE; // upstream-controlled text

beforeEach(() => {
  vi.clearAllMocks();
  dbMocks.getProviderConnections.mockResolvedValue([
    { id: "acct-a", provider: "openai", name: "acct-a", backoffLevel: 0 },
  ]);
});

describe("body-too-large 502 is request-scoped via the structured marker", () => {
  it("marks only the structured code request-scoped, never the message text", () => {
    expect(checkFallbackError(502, UPSTREAM_BODY_TOO_LARGE_MESSAGE, 0, "openai", UPSTREAM_BODY_TOO_LARGE_CODE)).toEqual({
      shouldFallback: false,
      cooldownMs: 0,
      requestScoped: true,
    });

    // Same message without the marker falls through to the transient default.
    const noMarker = checkFallbackError(502, UPSTREAM_BODY_TOO_LARGE_MESSAGE, 0, "openai");
    expect(noMarker.shouldFallback).toBe(true);
    expect(noMarker.cooldownMs).toBeGreaterThan(0);
  });

  it("does not let an upstream body containing the phrase turn 429/401 request-scoped", () => {
    const rateLimited = checkFallbackError(429, `slow down: ${PHRASE}`, 0, "openai");
    expect(rateLimited.shouldFallback).toBe(true);
    expect(rateLimited.requestScoped).toBeFalsy();

    const unauthorised = checkFallbackError(401, `invalid key: ${PHRASE}`, 0, "openai");
    expect(unauthorised.shouldFallback).toBe(true);
    expect(unauthorised.requestScoped).toBeFalsy();
  });

  it("writes no lock for the marked result, so the next request is not blocked", async () => {
    const result = await markAccountUnavailable(
      "acct-a", 502, UPSTREAM_BODY_TOO_LARGE_MESSAGE, "openai", "model-a", null, UPSTREAM_BODY_TOO_LARGE_CODE,
    );

    expect(result).toEqual({ shouldFallback: false, cooldownMs: 0 });
    expect(dbMocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("still falls back with a cooldown for read_error and for unmatched 5xx", () => {
    const readError = checkFallbackError(502, UPSTREAM_BODY_READ_FAILED_MESSAGE, 0, "openai");
    expect(readError.shouldFallback).toBe(true);
    expect(readError.cooldownMs).toBeGreaterThan(0);

    const other = checkFallbackError(502, "upstream exploded", 0, "openai");
    expect(other.shouldFallback).toBe(true);
    expect(other.cooldownMs).toBeGreaterThan(0);
  });

  it("the call sites attach the marker to the response, and not to read_error", () => {
    const tooLarge = createErrorResult(
      502,
      UPSTREAM_BODY_TOO_LARGE_MESSAGE,
      undefined,
      { [REQUEST_ERROR_CODE_HEADER]: UPSTREAM_BODY_TOO_LARGE_CODE },
    );
    expect(getRequestErrorCode(tooLarge.response)).toBe(UPSTREAM_BODY_TOO_LARGE_CODE);

    const readError = createErrorResult(502, UPSTREAM_BODY_READ_FAILED_MESSAGE);
    expect(getRequestErrorCode(readError.response)).toBeNull();
  });
});
