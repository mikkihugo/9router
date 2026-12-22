/**
 * The `muse-cli` transport drives the Muse Session Protocol, which has no
 * client-tool contract: `turn/start` carries no `tools` member and a turn input
 * part is text|image|skill|video. A request that declares tools (or carries tool
 * results) can never be served by that connection, so it must be filtered out as
 * ineligible before selection — not attempted and refused with a 400 that ends
 * the combo member's turn.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(async () => {}),
  validateApiKey: vi.fn(),
  getSettings: vi.fn(async () => ({})),
  getProxyPools: vi.fn(async () => []),
}));

vi.mock("@/lib/localDb", () => dbMocks);
vi.mock("@/lib/network/connectionProxy", () => ({
  pickProxyPoolId: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(async () => ({})),
}));
vi.mock("@/shared/constants/providers.js", () => ({
  FREE_PROVIDERS: {},
  resolveProviderId: (provider) => provider,
}));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));

const { getProviderCredentials } = await import("../../src/sse/services/auth.js");

const MODEL = "muse-spark-1.3-contributor";

const cliConnection = () => ({
  id: "muse-cli",
  provider: "muse",
  authType: "apikey",
  name: "Muse Code CLI (local)",
  priority: 1,
  isActive: true,
  apiKey: "",
  providerSpecificData: { authMode: "muse-cli" },
});

const oauthConnection = (extra = {}) => ({
  id: "muse-oauth",
  provider: "muse",
  authType: "oauth",
  name: "mikki@hugo.dk",
  priority: 2,
  isActive: true,
  accessToken: "LLM|subscription",
  providerSpecificData: {},
  ...extra,
});

const select = (options) => getProviderCredentials("muse", null, MODEL, { serviceKind: "llm", ...options });

describe("muse-cli connection eligibility for tool requests", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("skips the muse-cli connection and serves the request from the subscription connection", async () => {
    dbMocks.getProviderConnections.mockResolvedValue([cliConnection(), oauthConnection()]);

    const credentials = await select({ requiresClientTools: true });

    expect(credentials?.connectionId).toBe("muse-oauth");
  });

  it("returns no credentials when the muse-cli connection is the only one", async () => {
    dbMocks.getProviderConnections.mockResolvedValue([cliConnection()]);

    expect(await select({ requiresClientTools: true })).toBeNull();
  });

  it("keeps the muse-cli connection for a text-only request", async () => {
    dbMocks.getProviderConnections.mockResolvedValue([cliConnection()]);

    const credentials = await select({});

    expect(credentials?.connectionId).toBe("muse-cli");
  });

  it("waits for the locked subscription connection instead of falling back to muse-cli", async () => {
    const lockedUntil = new Date(Date.now() + 60_000).toISOString();
    dbMocks.getProviderConnections.mockResolvedValue([
      cliConnection(),
      oauthConnection({ [`modelLock_${MODEL}`]: lockedUntil }),
    ]);

    const credentials = await select({ requiresClientTools: true });

    expect(credentials).toMatchObject({ allRateLimited: true, retryAfter: lockedUntil });
  });
});
