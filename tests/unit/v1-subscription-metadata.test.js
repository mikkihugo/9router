import { afterEach, describe, expect, it, vi } from "vitest";

const { getProviderConnections, getDisabledModels, fetchCatalog, resolveConnectionProxyConfig, getCombos } = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getDisabledModels: vi.fn(),
  fetchCatalog: vi.fn(),
  getCombos: vi.fn(async () => []),
  resolveConnectionProxyConfig: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections,
  getCombos,
  getCustomModels: async () => [],
  getModelAliases: async () => ({}),
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels }));
vi.mock("open-sse/utils/proxyFetch.js", async (importOriginal) => ({
  ...await importOriginal(),
  proxyAwareFetch: fetchCatalog,
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig,
}));

const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");
const find = (models, provider, id) => models.find((model) => model.id === `${provider}/${id}`);
const isSubscriptionRequest = (url) => {
  const { hostname, pathname } = new URL(url);
  return pathname === "/backend-api/codex/models" || hostname === "cli-chat-proxy.grok.com";
};

function configureAccounts() {
  resolveConnectionProxyConfig.mockResolvedValue({});
  getDisabledModels.mockResolvedValue({
    cx: ["gpt-5.6-sol-review", "gpt-5.6-terra-review", "gpt-5.6-luna-review"],
  });
  getProviderConnections.mockResolvedValue([
    {
      id: "codex-fixture",
      provider: "codex",
      isActive: true,
      accessToken: "codex-test",
      refreshToken: "codex-refresh-test",
      providerSpecificData: { workspaceId: "workspace-fixture", chatgptAccountId: "account-fixture" },
    },
    {
      id: "grok-fixture",
      provider: "grok-cli",
      isActive: true,
      accessToken: "grok-test",
      refreshToken: "grok-refresh-test",
      providerSpecificData: { enabledModels: ["grok-4.7"] },
    },
  ]);
  vi.stubGlobal("fetch", fetchCatalog);
}

afterEach(() => {
  vi.unstubAllGlobals();
  fetchCatalog.mockReset();
  getCombos.mockResolvedValue([]);
});

describe("subscription model metadata in /v1/models", () => {
  it("uses each CLI catalog's own headers and metadata for selectable IDs", async () => {
    configureAccounts();
    fetchCatalog.mockImplementation(async (url, options) => {
      const headers = new Headers(options.headers);
      if (new URL(url).pathname === "/backend-api/codex/models") {
        expect(headers.get("authorization")).toBe("Bearer codex-test");
        expect(headers.get("originator")).toBe("codex_cli_rs");
        expect(headers.get("chatgpt-account-id")).toBe("workspace-fixture");
        const version = new URL(url).searchParams.get("client_version");
        expect(headers.get("user-agent")).toBe(`codex_cli_rs/${version}`);
        expect(headers.get("version")).toBe(version);
        return Response.json({ models: [
          { slug: "gpt-reserve", context_window: 272000, max_context_window: 872000 },
          { slug: "gpt-6.2-sol", context_window: 500000, max_context_window: 872000, input_modalities: ["text", "image"] },
          { slug: "codex-unlisted", context_window: 9999 },
        ] });
      }
      if (url === "https://cli-chat-proxy.grok.com/v1/models") {
        expect(headers.get("authorization")).toBe("Bearer grok-test");
        expect(headers.get("user-agent")).toMatch(/^grok-shell\//);
        expect(headers.get("x-grok-client-identifier")).toBe("grok-shell");
        expect(headers.get("x-xai-token-auth")).toBe("xai-grok-cli");
        return Response.json({ data: [
          { id: "grok-4.7", context_window: 256000, context_windows: [256000, 500000] },
          { id: "grok-4.6", context_window: 256000 },
        ] });
      }
      return new Response(null, { status: 404 });
    });

    const models = await buildModelsList(["llm"]);
    expect(find(models, "cx", "gpt-6.2-sol")).toMatchObject({
      context_length: 500000,
      max_context_length: 872000,
      capabilities: { vision: true },
    });
    expect(find(models, "cx", "gpt-6.2-sol[1m]").context_length).toBe(872000);
    expect(find(models, "cx", "gpt-reserve")).toMatchObject({
      context_length: 272000,
      max_context_length: 872000,
    });
    expect(find(models, "cx", "codex-unlisted")).toBeUndefined();
    for (const flavor of ["sol", "terra", "luna"]) {
      expect(find(models, "cx", `gpt-5.6-${flavor}`)).toBeDefined();
      expect(find(models, "cx", `gpt-5.6-${flavor}-review`)).toBeUndefined();
    }
    expect(find(models, "gcli", "grok-4.7")).toMatchObject({
      context_length: 256000,
      context_windows: [256000, 500000],
    });
    expect(find(models, "gcli", "grok-4.6")).toBeUndefined();
  });

  it("keeps local metadata and selectable IDs when the subscription endpoint fails", async () => {
    configureAccounts();
    fetchCatalog.mockImplementation(async () => new Response(null, { status: 401 }));
    const models = await buildModelsList(["llm"]);
    expect(find(models, "cx", "gpt-6.2-sol").context_length).toBeGreaterThan(500000);
    expect(find(models, "cx", "gpt-reserve")).toMatchObject({
      context_length: 272000,
      max_context_length: 872000,
    });
    expect(fetchCatalog.mock.calls.filter(([url]) => isSubscriptionRequest(url))).toHaveLength(2);
    expect(find(models, "gcli", "grok-4.7")).toMatchObject({
      context_length: 256000,
      context_windows: [256000, 500000],
    });
  });

  it.each([
    { source: "error" },
    { source: "none", proxyPoolId: "missing-pool", strictProxy: false },
  ])("uses the resolved proxy and skips discovery for unavailable proxy config %j", async (unavailableProxy) => {
    configureAccounts();
    const codexProxy = { source: "pool", proxyPoolId: "codex-pool", strictProxy: true };
    resolveConnectionProxyConfig.mockImplementation(async (data) =>
      data.workspaceId ? codexProxy : unavailableProxy);
    fetchCatalog.mockImplementation(async () => new Response(null, { status: 503 }));

    const models = await buildModelsList(["llm"]);
    const discovery = fetchCatalog.mock.calls.filter(([url]) => isSubscriptionRequest(url));
    expect(discovery).toHaveLength(1);
    expect(discovery[0][2]).toBe(codexProxy);
    expect(find(models, "cx", "gpt-reserve").context_length).toBe(272000);
    expect(find(models, "gcli", "grok-4.7").context_length).toBe(256000);
  });

  it("falls back within one shared wait when both catalogs stall", async () => {
    configureAccounts();
    vi.useFakeTimers();
    try {
      fetchCatalog.mockImplementation((url) => isSubscriptionRequest(url)
        ? new Promise(() => {})
        : Promise.resolve(new Response(null, { status: 404 })));
      const listing = buildModelsList(["llm"]);
      await vi.advanceTimersByTimeAsync(0);
      const discovery = fetchCatalog.mock.calls.filter(([url]) => isSubscriptionRequest(url));
      expect(discovery).toHaveLength(2);
      const finished = vi.fn();
      void listing.then(finished);
      await vi.advanceTimersByTimeAsync(2999);
      expect(finished).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      const models = await listing;
      expect(find(models, "cx", "gpt-reserve").context_length).toBe(272000);
      expect(find(models, "gcli", "grok-4.7").context_length).toBe(256000);
      expect(discovery.every(([, options]) => options.signal.aborted)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])("preserves metadata and hides review aliases on static fallback (disable lookup fails: %s)", async (disableLookupFailed) => {
    configureAccounts();
    getProviderConnections.mockRejectedValueOnce(new Error("connections unavailable"));
    if (disableLookupFailed) getDisabledModels.mockRejectedValueOnce(new Error("disables unavailable"));
    fetchCatalog.mockImplementation(async () => new Response(null, { status: 404 }));

    const models = await buildModelsList(["llm"]);
    expect(find(models, "cx", "gpt-reserve")).toMatchObject({
      context_length: 272000,
      max_context_length: 872000,
      capabilities: { contextWindow: 272000 },
    });
    expect(find(models, "gcli", "grok-4.7")).toMatchObject({
      context_length: 256000,
      context_windows: [256000, 500000],
      capabilities: { contextWindow: 256000 },
    });
    for (const flavor of ["sol", "terra", "luna"]) {
      expect(find(models, "cx", `gpt-5.6-${flavor}-review`)).toBeUndefined();
    }
    expect(fetchCatalog.mock.calls.filter(([url]) => isSubscriptionRequest(url))).toHaveLength(0);
  });
});

it.each(["live", "timeout"])("publishes the effective context and selectable windows for subscription combo seats on %s", async (source) => {
  configureAccounts();
  getCombos.mockResolvedValue([
    { name: "reserve", models: ["cx/gpt-reserve"] },
    { name: "grok", models: ["gcli/grok-4.7(high)"] },
    { name: "extended", models: ["cx/gpt-6.2-sol[1m]"] },
    { name: "mixed", models: ["reserve", "grok"] },
  ]);
  fetchCatalog.mockImplementation(async url => {
    if (source === "timeout") throw new DOMException("Timed out", "TimeoutError");
    if (new URL(url).pathname === "/backend-api/codex/models") {
      return Response.json({ models: [
        { slug: "gpt-reserve", context_window: 280000, max_context_window: 880000 },
        { slug: "gpt-6.2-sol", context_window: 400000, max_context_window: 872000 },
      ] });
    }
    return Response.json({ data: [
      { id: "grok-4.7", context_window: 250000, context_windows: [250000, 490000] },
    ] });
  });
  const models = await buildModelsList(["llm"]);
  const row = id => models.find(model => model.id === id);
  for (const [combo, seat] of [["reserve", "cx/gpt-reserve"], ["grok", "gcli/grok-4.7"], ["extended", "cx/gpt-6.2-sol[1m]"]]) {
    expect(row(combo).context_length).toBe(row(seat).context_length);
    expect(row(combo).max_context_length).toBe(row(seat).max_context_length);
    expect(row(combo).context_windows).toEqual(row(seat).context_windows);
  }
  expect(row("reserve")).toMatchObject({
    context_length: source === "live" ? 280000 : 272000,
    max_context_length: source === "live" ? 880000 : 872000,
  });
  expect(row("grok")).toMatchObject({
    context_length: source === "live" ? 250000 : 256000,
    context_windows: source === "live" ? [250000, 490000] : [256000, 500000],
  });
  if (source === "live") {
    expect(row("extended")).toMatchObject({ context_length: 872000, max_context_length: 872000 });
  }
  expect(row("mixed").context_length).toBe(source === "live" ? 250000 : 256000);
  expect(row("mixed").max_context_length).toBe(source === "live" ? 490000 : 500000);
});
