import { expect, it, vi } from "vitest";

const { getProviderConnections } = vi.hoisted(() => ({ getProviderConnections: vi.fn() }));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections,
  validateApiKey: vi.fn(),
  updateProviderConnection: vi.fn(),
  getSettings: async () => ({}),
  getProxyPools: async () => [],
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: async () => ({}),
  pickProxyPoolId: vi.fn(),
}));

const { getProviderCredentials } = await import("../../src/sse/services/auth.js");

it("uses the account allowed to serve a canonical hosted tag", async () => {
  getProviderConnections.mockResolvedValue([
    { id: "denied", providerSpecificData: { enabledModels: ["glm-5.3"] } },
    { id: "allowed", providerSpecificData: { prefix: "cloud-team", enabledModels: ["cloud-team/gemma4:cloud"] } },
  ]);
  const credentials = await getProviderCredentials("ollama", null, "gemma4:31b");
  expect(credentials?.connectionId).toBe("allowed");
  expect(await getProviderCredentials("ollama", null, "gemma4:4b")).toBeNull();
  expect((await getProviderCredentials("ollama", null, "webfetch:ollama"))?.connectionId).toBe("denied");
});


it("recognizes thinking overrides in saved Cloud allowlist IDs without merging other suffixes", async () => {
  getProviderConnections.mockResolvedValue([
    { id: "allowed", providerSpecificData: { enabledModels: ["ollama/gemma4:cloud(low)"] } },
  ]);
  expect(await getProviderCredentials("ollama", null, "gemma4:31b(unknown)")).toBeNull();
  expect(await getProviderCredentials("ollama", null, "gemma4:31b(constructor)")).toBeNull();
  expect(await getProviderCredentials("ollama", null, "gemma4:4b(high)")).toBeNull();
  const credentials = await getProviderCredentials("ollama", null, "gemma4:31b(high)");
  expect(credentials?.connectionId).toBe("allowed");
});
