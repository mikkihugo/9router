// The xAI OAuth refresh must never put the token endpoint error body into a
// log, a warning or an API response: an upstream OAuth error can carry an
// account, a team, an email or a request id. The internal classification
// (invalid_grant / invalid_request) survives; the body does not.
//
// Every fetch is stubbed: no test reaches auth.x.ai.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const SENSITIVE_ACCOUNT = "acct-9f31c2@example.com";
const SENSITIVE_TEAM = "team-88213-xai";

// The xAI OAuth service pulls in the whole provider registry on import.
const IMPORT_TIMEOUT_MS = 60000;

function capturingLogger() {
  const calls = [];
  const record = (...args) => { calls.push(args); };
  return { calls, warn: record, error: record, info: record, debug: record, log: record };
}

function tokenEndpointErrorBody() {
  return JSON.stringify({
    error: "invalid_grant",
    error_description: `refresh token rejected for ${SENSITIVE_ACCOUNT} (${SENSITIVE_TEAM})`,
  });
}

describe("xAI OAuth refresh error sanitization", () => {
  let refreshXaiToken;
  let resolveXaiModels;
  let exchangeTokens;

  beforeAll(async () => {
    vi.resetModules();
    ({ refreshXaiToken } = await import("../../open-sse/services/tokenRefresh/providers.js"));
    ({ resolveXaiModels } = await import("../../open-sse/services/xaiModels.js"));
    ({ exchangeTokens } = await import("../../src/lib/oauth/providers/index.js"));
  }, IMPORT_TIMEOUT_MS);

  beforeEach(() => {
    // The proxy fetch module patches globalThis.fetch when it loads, so the
    // stub goes in after the modules are loaded.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(tokenEndpointErrorBody(), {
      status: 400,
      headers: { "content-type": "application/json" },
    })));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it("test_refresh_when_the_upstream_refuses_keeps_the_body_out_of_the_log", async () => {
    const log = capturingLogger();
    const result = await refreshXaiToken("refresh-token-sanitized", log);

    const logged = JSON.stringify(log.calls);
    expect(logged).not.toContain(SENSITIVE_ACCOUNT);
    expect(logged).not.toContain(SENSITIVE_TEAM);
    expect(result).toEqual({ error: "invalid_grant" });
  });

  it("test_refresh_when_the_upstream_refuses_still_classifies_the_failure", async () => {
    const result = await refreshXaiToken("refresh-token-classified", capturingLogger());

    expect(result).toEqual({ error: "invalid_grant" });
    expect(JSON.stringify(result)).not.toContain(SENSITIVE_ACCOUNT);
  });

  it("test_exchange_when_the_upstream_refuses_keeps_the_body_out_of_the_error", async () => {
    let thrown = null;
    try {
      await exchangeTokens(
        "xai",
        "auth-code",
        "http://127.0.0.1:56121/callback",
        "verifier-1",
        "state-1",
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeTruthy();
    expect(thrown.message).not.toContain(SENSITIVE_ACCOUNT);
    expect(thrown.message).not.toContain(SENSITIVE_TEAM);
    expect(thrown.status).toBe(400);
  });

  it("test_discovery_when_the_refresh_fails_keeps_the_body_out_of_the_warning_and_the_log", async () => {
    const log = capturingLogger();
    const result = await resolveXaiModels({
      accessToken: "old-access-token",
      refreshToken: "refresh-token-discovery",
    }, {
      fetchFn: vi.fn(async () => new Response(null, { status: 401 })),
      log,
    });

    expect(result.warning).not.toContain(SENSITIVE_ACCOUNT);
    expect(result.warning).not.toContain(SENSITIVE_TEAM);
    const logged = JSON.stringify(log.calls);
    expect(logged).not.toContain(SENSITIVE_ACCOUNT);
    expect(logged).not.toContain(SENSITIVE_TEAM);
  });
});
