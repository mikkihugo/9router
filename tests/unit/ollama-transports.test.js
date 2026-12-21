import { describe, expect, it, vi } from "vitest";

import { PROVIDERS } from "../../open-sse/config/providers.js";
import { getProviderModels } from "../../open-sse/config/providerModels.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";

const MODEL = getProviderModels("ollama")[0].id;


describe("Ollama Cloud native default", () => {
  it("talks to the native chat endpoint like upstream, keeping local Ollama native too", () => {
    expect(PROVIDERS.ollama.baseUrl).toBe("https://ollama.com/api/chat");
    expect(PROVIDERS.ollama.format).toBe("ollama");
    expect(PROVIDERS["ollama-local"].format).toBe("ollama");
  });

  it("builds the native endpoint with bearer auth", () => {
    const executor = new DefaultExecutor("ollama");
    const url = executor.buildUrl(MODEL, true, 0, { apiKey: "ollama-test-key" });
    const headers = executor.buildHeaders({ apiKey: "ollama-test-key", providerSpecificData: {} }, true, url, MODEL);
    expect(url).toBe("https://ollama.com/api/chat");
    expect(headers.Authorization).toBe("Bearer ollama-test-key");
  });
});
const { executeMock } = vi.hoisted(() => ({ executeMock: vi.fn() }));
vi.mock("../../open-sse/executors/index.js", () => ({ getExecutor: () => ({ noAuth: true, execute: executeMock }) }));
vi.mock("../../open-sse/utils/requestLogger.js", () => ({ createRequestLogger: async () => ({ logClientRawRequest: vi.fn(), logRawRequest: vi.fn(), logTargetRequest: vi.fn(), logProviderResponse: vi.fn(), logConvertedResponse: vi.fn(), logError: vi.fn() }) }));
vi.mock("@/lib/usageDb.js", () => ({ trackPendingRequest: vi.fn(), appendRequestLog: vi.fn(async () => {}), saveRequestDetail: vi.fn(async () => {}), saveRequestUsage: vi.fn(async () => {}) }));

const { getProviderConnections } = vi.hoisted(() => ({ getProviderConnections: vi.fn() }));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections,
  getProviderConnectionById: async () => null,
  getSettings: async () => ({}),
  updateProviderConnection: vi.fn(),
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: async () => ({}),
  pickProxyPoolId: vi.fn(),
}));

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");



describe("Ollama Cloud request routing", () => {
  it("declares no extra transports, so every client format reaches the native endpoint", () => {
    expect(PROVIDERS.ollama.transports).toBeUndefined();
  });

  it.each([
    ["generic OpenAI", undefined, "openai"],
    ["explicit chat", "/v1/chat/completions", "openai"],
    ["explicit responses", "/v1/responses", "openai-responses"],
    ["generic Claude", undefined, "claude"],
    ["explicit Claude", "/v1/messages", "claude"],
  ])("routes %s to the native endpoint while streaming", async (_label, endpoint, sourceFormat) => {
    const expectedUrl = "https://ollama.com/api/chat";
    executeMock.mockReset();
    executeMock.mockResolvedValueOnce({ response: new Response('data: [DONE]\n\n', { status: 200, headers: { "content-type": "text/event-stream" } }), url: expectedUrl, headers: {}, transformedBody: null });
    const credentials = { apiKey: "ollama-test-key", providerSpecificData: {} };
    const body = sourceFormat === "openai-responses"
      ? { model: `ollama/${MODEL}`, input: "hi", stream: true }
      : { model: `ollama/${MODEL}`, messages: [{ role: "user", content: "hi" }], stream: true };
    await handleChatCore({ body, modelInfo: { provider: "ollama", model: MODEL }, credentials, clientRawRequest: endpoint ? { endpoint } : null, sourceFormatOverride: sourceFormat, connectionId: "ollama-test", log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() } });
    const call = executeMock.mock.calls[0][0];
    const executor = new DefaultExecutor("ollama");
    expect(executor.buildUrl(MODEL, true, 0, call.credentials)).toBe(expectedUrl);
    expect(call.stream).toBe(true);
    const headers = executor.buildHeaders(call.credentials, true, expectedUrl, MODEL);
    expect(headers.Authorization).toBe("Bearer ollama-test-key");
  });
});

describe("Ollama Cloud model identifiers", () => {
  it.each([
    ["explicit cloud", "ollama/foo:cloud", {}, "ollama", "foo"],
    ["gemma cloud alias", "ollama/gemma4:cloud", {}, "ollama", "gemma4:31b"],
    ["configured string alias", "my-cloud", { "my-cloud": "ollama/foo:cloud" }, "ollama", "foo"],
    ["configured object alias", "my-cloud", { "my-cloud": { provider: "ollama", model: "foo:cloud" } }, "ollama", "foo"],
    ["semantic tag", "ollama/foo:latest", {}, "ollama", "foo:latest"],
    ["local cloud tag", "ollama-local/foo:cloud", {}, "ollama-local", "foo:cloud"],
  ])("normalizes %s without changing unrelated tags", async (_label, input, aliases, provider, model) => {
    const { getModelInfoCore } = await import("../../open-sse/services/model.js");
    expect(await getModelInfoCore(input, aliases)).toEqual({ provider, model });
  });
});




it("uses live Cloud models and normalizes saved allow and deny lists", async () => {
  const { buildModelGroups, LIVE_CATALOG_PROVIDERS } = await import("@/shared/utils/selectableModels.js");
  expect(LIVE_CATALOG_PROVIDERS).toContain("ollama");
  const row = { id: "gemma4:31b", name: "Gemma", kind: "llm", capabilities: { vision: true } };
  const connection = { provider: "ollama", isActive: true, providerSpecificData: { enabledModels: ["gemma4:cloud"] } };
  const args = { connections: [connection], allConnections: [connection], liveModels: { ollama: [row] } };
  expect(buildModelGroups(args).ollama.models).toEqual(expect.arrayContaining([expect.objectContaining({ id: row.id, caps: { vision: true } })]));
  expect(buildModelGroups({ ...args, disabledModels: { ollama: ["gemma4:cloud"] } }).ollama).toBeUndefined();
});


it("does not substitute stale Cloud models for an empty catalog", async () => {
  const { buildModelGroups } = await import("@/shared/utils/selectableModels.js");
  const connection = { provider: "ollama", isActive: true };
  expect(buildModelGroups({ connections: [connection], allConnections: [connection], liveModels: { ollama: [] } }).ollama).toBeUndefined();
});

it("keeps vision chat and decision models in their respective pickers", async () => {
  const { buildModelGroups } = await import("@/shared/utils/selectableModels.js");
  const connection = { provider: "ollama", isActive: true };
  const liveModels = { ollama: [{ id: "vision", name: "Vision", kind: "llm", capabilities: { vision: true } }, { id: "decision", name: "Decision", kind: "systemone" }] };
  const args = { connections: [connection], allConnections: [connection], liveModels };
  expect(buildModelGroups(args).ollama.models.map((m) => m.id)).toEqual(["vision"]);
  expect(buildModelGroups({ ...args, kindFilter: "systemone" }).ollama.models.map((m) => m.id)).toEqual(["decision"]);
});

it("reports unsupported Ollama compact without opening an inference stream", async () => {
  executeMock.mockReset();
  const result = await handleChatCore({
    body: { model: "ollama/gpt-oss:120b", input: "history", _compact: true },
    modelInfo: { provider: "ollama", model: MODEL },
    credentials: { apiKey: "test-key", providerSpecificData: {} },
    clientRawRequest: { endpoint: "/v1/responses/compact" },
    sourceFormatOverride: "openai-responses",
  });
  expect(result.response.status).toBe(501);
  expect(executeMock).not.toHaveBeenCalled();
});


it("routes picker thinking overrides through an allowlisted Cloud account", async () => {
  getProviderConnections.mockResolvedValue([
    { id: "denied", providerSpecificData: { enabledModels: ["glm-5.3"] } },
    { id: "allowed", apiKey: "test-key", providerSpecificData: { enabledModels: ["gemma4:cloud", "gpt-oss:120b"] } },
  ]);
  const { POST } = await import("../../src/app/api/v1/chat/completions/route.js");
  const chat = model => POST(new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], stream: true }),
  }));
  executeMock.mockReset();
  expect((await chat("ollama/gemma4:cloud(unknown)")).status).toBe(404);
  expect((await chat("ollama/gemma4:4b(high)")).status).toBe(404);
  expect(executeMock).not.toHaveBeenCalled();

  executeMock.mockImplementation(async () => ({
    response: new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }),
    url: "https://ollama.com/v1/chat/completions",
    headers: {},
  }));
  const gemma = await chat("ollama/gemma4:cloud(high)");
  expect(gemma.status).toBe(200);
  await gemma.text();
  const gpt = await chat("ollama/gpt-oss:120b(high)");
  expect(gpt.status).toBe(200);
  await gpt.text();
  expect(executeMock.mock.calls.map(([call]) => call.credentials.connectionId)).toEqual(["allowed", "allowed"]);
  expect(executeMock.mock.calls[0][0].model).toBe("gemma4:31b(high)");
  expect(executeMock.mock.calls[0][0].body.model).toBe("gemma4:31b");
  // Native /api/chat reads only think; gpt-oss takes the level.
  expect(executeMock.mock.calls[1][0].body).toMatchObject({
    model: "gpt-oss:120b",
    think: "high",
  });
  expect(executeMock.mock.calls[1][0].body.reasoning_effort).toBeUndefined();
});
