/**
 * Meta answers 403 `client_attestation_denied` when a Muse Code subscription
 * request declares a flat function tool whose name collides with a Muse Code
 * builtin. The gate reads the declared names, not the client identity, and one
 * colliding name fails the whole request — so a builtin this release does not
 * know yet takes the lane down.
 *
 * The executor retries such a refusal ONCE with every declared function tool
 * aliased and restores the caller's spellings in the reply, stream and
 * non-stream alike (ADAPTER_CONTRACT v3, "Automatic fallback").
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { fetchStub } = vi.hoisted(() => ({ fetchStub: vi.fn() }));

// The module, not global fetch: proxyAwareFetch keeps its own reference to the
// original, so a stubbed global would let the request reach api.meta.ai.
vi.mock("../../open-sse/utils/proxyFetch.js", async (importOriginal) => ({
  ...(await importOriginal()),
  proxyAwareFetch: fetchStub,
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
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

vi.mock("../../open-sse/translator/concerns/image.js", () => ({
  encodeDataUri: (mimeType, base64) => `data:${mimeType};base64,${base64}`,
  parseDataUri: () => ({ mimeType: "image/png", base64: "" }),
  fetchImageAsBase64: async () => null,
}));

import { FORMATS } from "../../open-sse/translator/formats.js";

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");

const MODEL = "muse-spark-1.3-contributor";

// The refusal Meta actually sends.
const ATTESTATION_DENIED = {
  error: {
    code: "client_attestation_denied",
    message: "This API key is billed to a Muse Code subscription. Muse Code subscriptions cover requests from the Muse Code client only. Use it in Muse Code, or use a standard API key for other clients.",
    type: "invalid_request_error",
  },
};

const silentLog = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function jsonResponse(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sseResponse(events) {
  const raw = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(raw, { status: 200, headers: { "content-type": "text/event-stream" } });
}

// Native Responses client: `create_goal` collides with a Muse builtin, so the
// translator aliases it up front; `get_weather` only gets aliased by the retry.
function responsesRequest({ stream = false, tools = true } = {}) {
  return handleChatCore({
    body: {
      model: `muse/${MODEL}`,
      stream,
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      ...(tools ? {
        tools: [
          { type: "function", name: "create_goal", description: "g", parameters: { type: "object", properties: {} } },
          { type: "function", name: "get_weather", description: "w", parameters: { type: "object", properties: {} } },
        ],
      } : {}),
    },
    modelInfo: { provider: "muse", model: MODEL },
    // Subscription (minted) key: accessToken and no apiKey is what makes the
    // museHeaders hook attach x-api-version.
    credentials: { accessToken: "LLM|subscription", providerSpecificData: {} },
    connectionId: "muse-oauth",
    sourceFormatOverride: FORMATS.OPENAI_RESPONSES,
    log: silentLog,
  });
}

const sentToolNames = () => fetchStub.mock.calls.map(([, options]) => JSON.parse(options.body).tools.map((t) => t.name));

describe("muse tool-name gate fallback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Drop queued one-shot responses too: a test that stops early must not leak
    // its second response into the next one.
    fetchStub.mockReset();
  });

  it("retries once with every declared tool aliased and restores the caller's names", async () => {
    fetchStub
      .mockResolvedValueOnce(jsonResponse(ATTESTATION_DENIED, 403))
      .mockResolvedValueOnce(jsonResponse({
        id: "resp_1",
        object: "response",
        status: "completed",
        model: MODEL,
        output: [{ type: "function_call", id: "fc_1", call_id: "call_1", name: "_get_weather", arguments: "{}" }],
      }, 200));

    const result = await responsesRequest();

    expect(result.success).toBe(true);
    // First attempt aliases only the known collision; the retry aliases every tool.
    expect(sentToolNames()).toEqual([["_create_goal", "get_weather"], ["__create_goal", "_get_weather"]]);
    expect(silentLog.warn).toHaveBeenCalledWith("MUSE", "gate refused; retried with all 2 tools aliased");

    const json = await result.response.json();
    expect(json.output[0].name).toBe("get_weather");
  });

  it("restores a name the translator had already aliased before the retry", async () => {
    fetchStub
      .mockResolvedValueOnce(jsonResponse(ATTESTATION_DENIED, 403))
      .mockResolvedValueOnce(jsonResponse({
        id: "resp_1",
        object: "response",
        status: "completed",
        model: MODEL,
        output: [{ type: "function_call", id: "fc_1", call_id: "call_1", name: "__create_goal", arguments: "{}" }],
      }, 200));

    const result = await responsesRequest();

    const json = await result.response.json();
    expect(json.output[0].name).toBe("create_goal");
  });

  it("restores the caller's names on the streaming reply too", async () => {
    fetchStub
      .mockResolvedValueOnce(jsonResponse(ATTESTATION_DENIED, 403))
      .mockResolvedValueOnce(sseResponse([
        { type: "response.output_item.added", output_index: 0, item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "_get_weather", arguments: "" } },
        { type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, delta: "{}" },
        { type: "response.function_call_arguments.done", item_id: "fc_1", output_index: 0, name: "_get_weather", arguments: "{}" },
        { type: "response.output_item.done", output_index: 0, item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "_get_weather", arguments: "{}" } },
        { type: "response.completed", response: { id: "resp_1", status: "completed", output: [{ id: "fc_1", type: "function_call", call_id: "call_1", name: "_get_weather", arguments: "{}" }] } },
      ]));

    const result = await responsesRequest({ stream: true });

    expect(result.success).toBe(true);
    const sse = await result.response.text();
    expect(fetchStub).toHaveBeenCalledTimes(2);
    expect(sse).not.toContain("_get_weather");
    expect(sse).toContain('"name":"get_weather"');
  });

  it("restores the caller's names in the tools echoed by a non-stream reply", async () => {
    fetchStub
      .mockResolvedValueOnce(jsonResponse(ATTESTATION_DENIED, 403))
      .mockResolvedValueOnce(jsonResponse({
        id: "resp_1",
        object: "response",
        status: "completed",
        model: MODEL,
        tools: [{ type: "function", name: "_get_weather", description: "w", parameters: { type: "object" } }],
        output: [{ type: "function_call", id: "fc_1", call_id: "call_1", name: "_get_weather", arguments: "{}" }],
      }, 200));

    const result = await responsesRequest();

    const json = await result.response.json();
    expect(json.tools[0].name).toBe("get_weather");
    expect(json.output[0].name).toBe("get_weather");
  });

  it("restores the caller's names in the tools echoed by stream events", async () => {
    fetchStub
      .mockResolvedValueOnce(jsonResponse(ATTESTATION_DENIED, 403))
      .mockResolvedValueOnce(sseResponse([
        { type: "response.created", response: { id: "resp_1", status: "in_progress", tools: [{ type: "function", name: "_get_weather" }] } },
        { type: "response.output_item.done", output_index: 0, item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "_get_weather", arguments: "{}" } },
        { type: "response.completed", response: { id: "resp_1", status: "completed", tools: [{ type: "function", name: "_get_weather" }], output: [{ id: "fc_1", type: "function_call", call_id: "call_1", name: "_get_weather", arguments: "{}" }] } },
      ]));

    const result = await responsesRequest({ stream: true });

    const sse = await result.response.text();
    expect(sse).not.toContain("_get_weather");
    expect(sse).toContain('"name":"get_weather"');
  });

  it("gives up after one retry so a persistent refusal still fails over", async () => {
    fetchStub.mockResolvedValue(jsonResponse(ATTESTATION_DENIED, 403));

    const result = await responsesRequest();

    expect(result.success).toBe(false);
    expect(result.status).toBe(403);
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });

  it("does not retry a request without tools", async () => {
    fetchStub.mockResolvedValue(jsonResponse(ATTESTATION_DENIED, 403));

    const result = await responsesRequest({ tools: false });

    expect(result.success).toBe(false);
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("does not retry an unrelated 403", async () => {
    fetchStub.mockResolvedValue(jsonResponse({ error: { code: "insufficient_quota", message: "quota" } }, 403));

    const result = await responsesRequest();

    expect(result.success).toBe(false);
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });
});
