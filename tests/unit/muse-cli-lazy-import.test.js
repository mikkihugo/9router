// Implementation guard: importing open-sse and running other providers (or HTTP
// `muse` connections) must NEVER load `@muse-code/sdk`. Only a `muse` connection
// with `providerSpecificData.authMode === "muse-cli"` may load it.
import { describe, it, expect, vi, beforeEach } from "vitest";

const { sdkState, fetchMock } = vi.hoisted(() => ({
  sdkState: { loaded: false, spawnMock: vi.fn() },
  fetchMock: vi.fn(),
}));

vi.mock("@muse-code/sdk", () => {
  sdkState.loaded = true;
  return { MuseClient: { spawn: sdkState.spawnMock } };
});

vi.mock("../../open-sse/utils/proxyFetch.js", async (importOriginal) => ({
  ...(await importOriginal()),
  proxyAwareFetch: fetchMock,
}));

vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(),
    logRawRequest: vi.fn(),
    logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(),
    logConvertedResponse: vi.fn(),
    logError: vi.fn(),
  }),
}));

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(() => ({ finish: vi.fn(), touch: vi.fn() })),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
  saveUsageStats: vi.fn(async () => {}),
}));

const { getExecutor } = await import("../../open-sse/executors/index.js");
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");

const silentLog = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

describe("muse-cli lazy SDK loading", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("does not import @muse-code/sdk for other providers or HTTP muse connections", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      id: "chatcmpl-http",
      object: "chat.completion",
      created: 1,
      model: "test",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }), { status: 200, headers: { "content-type": "application/json" } }));

    await getExecutor("openai").execute({
      model: "gpt-4o",
      body: { model: "gpt-4o", messages: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials: { apiKey: "sk-test" },
      log: silentLog,
    });

    await handleChatCore({
      body: { model: "muse/muse-spark-1.3", stream: false, messages: [{ role: "user", content: "hi" }] },
      modelInfo: { provider: "muse", model: "muse-spark-1.3" },
      credentials: { authType: "oauth", accessToken: "LLM|sub", providerSpecificData: {} },
      connectionId: "conn-muse-oauth",
      sourceFormatOverride: "openai",
      log: silentLog,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sdkState.loaded).toBe(false);
    expect(sdkState.spawnMock).not.toHaveBeenCalled();
  });

  it("imports @muse-code/sdk only when a muse-cli connection executes", async () => {
    const sendUserTurn = vi.fn(async () => ({
      turnId: "t1",
      deltas: async function* () { yield { itemId: "i1", delta: "ok" }; },
      completed: Promise.resolve({ kind: "completed", params: { terminal: "completed" } }),
    }));
    sdkState.spawnMock.mockResolvedValue({
      startSession: vi.fn(async () => ({ sessionId: "s1", sendUserTurn, setModel: vi.fn() })),
      close: vi.fn(async () => {}),
    });

    expect(sdkState.loaded).toBe(false);
    const result = await handleChatCore({
      body: { model: "muse/muse-spark-1.3", stream: false, messages: [{ role: "user", content: "hi" }] },
      modelInfo: { provider: "muse", model: "muse-spark-1.3" },
      credentials: { authType: "apikey", apiKey: "", providerSpecificData: { authMode: "muse-cli" } },
      connectionId: "conn-muse-cli-lazy",
      sourceFormatOverride: "openai",
      log: silentLog,
    });

    expect(result.success).toBe(true);
    expect(sdkState.loaded).toBe(true);
    expect(sdkState.spawnMock).toHaveBeenCalledTimes(1);
  });
});
