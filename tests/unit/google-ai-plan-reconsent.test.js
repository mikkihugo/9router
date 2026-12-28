import { describe, it, expect, vi, beforeEach } from "vitest";

// The provider reaches Google only through these two calls; stub them so the
// test never leaves the process.
vi.mock("open-sse/services/googleAiPlanAuth.js", () => ({
  exchangeGoogleAiPlanCode: vi.fn(),
  refreshGoogleAiPlanToken: vi.fn(),
}));

import { exchangeGoogleAiPlanCode, refreshGoogleAiPlanToken } from "open-sse/services/googleAiPlanAuth.js";
import googleAiPlanProvider from "../../src/lib/oauth/providers/google-ai-plan.js";

const REDIRECT_URI = "http://127.0.0.1:51999/oauth2callback";
const QUOTA_SCOPE = "https://www.googleapis.com/auth/generative-language.peruserquota";

function encodeSegment(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

// Minimal id token: the provider checks the claims it needs, nothing else.
function idToken({ nonce, email }) {
  const claims = {
    iss: "https://accounts.google.com",
    aud: googleAiPlanProvider.config.clientId,
    exp: Math.floor(Date.now() / 1000) + 3600,
    nonce,
    sub: "google-user-1",
    email,
  };
  return `${encodeSegment({ alg: "RS256", typ: "JWT" })}.${encodeSegment(claims)}.signature`;
}

// The authorize URL carries the nonce the exchange has to see.
function nonceOf(authUrl) {
  return new URL(authUrl).searchParams.get("nonce");
}

// A Google answer that omits the refresh token: the grant is short, so the
// account has to approve again.
function shortGrant(nonce, email) {
  return {
    id_token: idToken({ nonce, email }),
    access_token: "access-token",
    expires_in: 3600,
    scope: "openid email profile",
  };
}

describe("google-ai-plan re-consent hint", () => {
  beforeEach(() => {
    exchangeGoogleAiPlanCode.mockReset();
    refreshGoogleAiPlanToken.mockReset();
    refreshGoogleAiPlanToken.mockResolvedValue({
      accessToken: "access-token",
      refreshToken: "refresh-token",
      expiresIn: 3600,
      providerSpecificData: {},
    });
  });

  it("keeps a failed grant's consent hint out of an unrelated attempt", async () => {
    const config = googleAiPlanProvider.config;
    const firstUrl = googleAiPlanProvider.buildAuthUrl(config, REDIRECT_URI, "state-first", "challenge-first");
    exchangeGoogleAiPlanCode.mockResolvedValue(shortGrant(nonceOf(firstUrl), "first@example.com"));

    await expect(
      googleAiPlanProvider.exchangeToken(config, "code", REDIRECT_URI, "verifier-first", "state-first"),
    ).rejects.toThrow(/refresh token/);

    // A later sign-in for another account must not inherit the failed grant's
    // consent prompt, nor its email as login_hint.
    const unrelatedUrl = new URL(
      googleAiPlanProvider.buildAuthUrl(config, REDIRECT_URI, "state-second", "challenge-second"),
    );

    expect(unrelatedUrl.searchParams.get("prompt")).toBeNull();
    expect(unrelatedUrl.searchParams.get("login_hint")).toBeNull();
  });

  it("asks for consent again when the failed attempt is retried", async () => {
    const config = googleAiPlanProvider.config;
    const firstUrl = googleAiPlanProvider.buildAuthUrl(config, REDIRECT_URI, "state-retry", "challenge-retry");
    exchangeGoogleAiPlanCode.mockResolvedValue(shortGrant(nonceOf(firstUrl), "retry@example.com"));

    await expect(
      googleAiPlanProvider.exchangeToken(config, "code", REDIRECT_URI, "verifier-retry", "state-retry"),
    ).rejects.toThrow(/refresh token/);

    // The retry names the attempt that failed, so the hint follows the retry.
    const retryUrl = new URL(
      googleAiPlanProvider.buildAuthUrl(config, REDIRECT_URI, "state-retry-next", "challenge-retry-next", {
        reconsentState: "state-retry",
      }),
    );

    expect(retryUrl.searchParams.get("prompt")).toBe("consent");
    expect(retryUrl.searchParams.get("login_hint")).toBe("retry@example.com");
  });

  it("spends the consent hint on the retry it was recorded for", async () => {
    const config = googleAiPlanProvider.config;
    const firstUrl = googleAiPlanProvider.buildAuthUrl(config, REDIRECT_URI, "state-once", "challenge-once");
    exchangeGoogleAiPlanCode.mockResolvedValue(shortGrant(nonceOf(firstUrl), "once@example.com"));

    await expect(
      googleAiPlanProvider.exchangeToken(config, "code", REDIRECT_URI, "verifier-once", "state-once"),
    ).rejects.toThrow(/refresh token/);

    const meta = { reconsentState: "state-once" };
    const retryUrl = new URL(
      googleAiPlanProvider.buildAuthUrl(config, REDIRECT_URI, "state-once-next", "challenge-once-next", meta),
    );
    expect(retryUrl.searchParams.get("prompt")).toBe("consent");

    // A second attempt naming the same failed state gets nothing: the hint
    // was spent by the first retry.
    const replayUrl = new URL(
      googleAiPlanProvider.buildAuthUrl(config, REDIRECT_URI, "state-once-third", "challenge-once-third", meta),
    );
    expect(replayUrl.searchParams.get("prompt")).toBeNull();
    expect(replayUrl.searchParams.get("login_hint")).toBeNull();
  });

  it("keeps a missing plan scope out of an unrelated attempt", async () => {
    const config = googleAiPlanProvider.config;
    const firstUrl = googleAiPlanProvider.buildAuthUrl(config, REDIRECT_URI, "state-scope", "challenge-scope");
    exchangeGoogleAiPlanCode.mockResolvedValue({
      ...shortGrant(nonceOf(firstUrl), "scope@example.com"),
      refresh_token: "refresh-token",
    });

    await expect(
      googleAiPlanProvider.exchangeToken(config, "code", REDIRECT_URI, "verifier-scope", "state-scope"),
    ).rejects.toThrow(/plan/);

    const unrelatedUrl = new URL(
      googleAiPlanProvider.buildAuthUrl(config, REDIRECT_URI, "state-scope-next", "challenge-scope-next"),
    );

    expect(unrelatedUrl.searchParams.get("prompt")).toBeNull();
    expect(unrelatedUrl.searchParams.get("login_hint")).toBeNull();

    // The retry of that attempt still asks the same account to approve.
    const retryUrl = new URL(
      googleAiPlanProvider.buildAuthUrl(config, REDIRECT_URI, "state-scope-retry", "challenge-scope-retry", {
        reconsentState: "state-scope",
      }),
    );
    expect(retryUrl.searchParams.get("prompt")).toBe("consent");
    expect(retryUrl.searchParams.get("login_hint")).toBe("scope@example.com");
  });

  it("grants the plan scope when the account approves the consent request", async () => {
    const config = googleAiPlanProvider.config;
    const firstUrl = googleAiPlanProvider.buildAuthUrl(config, REDIRECT_URI, "state-approve", "challenge-approve");
    exchangeGoogleAiPlanCode.mockResolvedValue({
      id_token: idToken({ nonce: nonceOf(firstUrl), email: "approve@example.com" }),
      access_token: "access-token",
      expires_in: 3600,
      scope: `openid email profile ${QUOTA_SCOPE}`,
      refresh_token: "refresh-token",
    });

    const tokens = await googleAiPlanProvider.exchangeToken(
      config,
      "code",
      REDIRECT_URI,
      "verifier-approve",
      "state-approve",
    );

    expect(tokens.refresh_token).toBe("refresh-token");
    expect(tokens.email).toBe("approve@example.com");
  });
});
