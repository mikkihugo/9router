import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

const { FORMATS } = await import("../../open-sse/translator/formats.js");
const { handleForcedSSEToJson } = await import("../../open-sse/handlers/chatCore/sseToJsonHandler.js");
const { fromResponsesTerminalStatus } = await import("../../open-sse/translator/concerns/finishReason.js");
const { checkFallbackError } = await import("../../open-sse/services/accountFallback.js");

const TEST_USAGE = { input_tokens: 20, output_tokens: 200, total_tokens: 220 };
const COMPLETE_TOOL_ITEM = {
  type: "function_call",
  id: "fc_1",
  call_id: "call_1",
  name: "shell",
  arguments: '{"cmd":"ls"}',
  status: "completed",
};

function sseResponse(events) {
  const encoder = new TextEncoder();
  const raw = events
    .map(({ event, data }) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`)
    .join("") + "data: [DONE]\n\n";
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(raw));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}

async function runNonStream(events, { sourceFormat = FORMATS.OPENAI, targetFormat = FORMATS.OPENAI_RESPONSES, rawBody = null } = {}) {
  const appendLog = vi.fn();
  const onRequestSuccess = vi.fn(async () => {});
  const providerResponse = rawBody !== null
    ? new Response(rawBody, { headers: { "content-type": "text/event-stream" } })
    : sseResponse(events);
  const result = await handleForcedSSEToJson({
    providerResponse,
    sourceFormat,
    targetFormat,
    provider: targetFormat === FORMATS.OPENAI_RESPONSES ? "muse" : "openai",
    model: "test-model",
    body: { model: "test-model", messages: [{ role: "user", content: "hi" }] },
    stream: false,
    requestStartTime: Date.now(),
    connectionId: "test-connection",
    clientRawRequest: { endpoint: "/v1/chat/completions" },
    trackDone: vi.fn(),
    appendLog,
    onRequestSuccess,
  });
  return { result, json: await result.response.json(), appendLog, onRequestSuccess };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Follow-up 1: content_filter safety signal takes precedence over tool calls", () => {
  it("fromResponsesTerminalStatus returns content_filter on incomplete/content_filter even with complete tool calls", () => {
    expect(fromResponsesTerminalStatus({ status: "incomplete", incompleteReason: "content_filter", hasToolCalls: true })).toBe("content_filter");
    expect(fromResponsesTerminalStatus({ status: "incomplete", incompleteReason: "content_filter", hasToolCalls: false, hasTruncatedToolCall: true })).toBe("content_filter");
  });

  it("keeps tool_calls precedence for incomplete/max_output_tokens with complete tool calls", () => {
    expect(fromResponsesTerminalStatus({ status: "incomplete", incompleteReason: "max_output_tokens", hasToolCalls: true })).toBe("tool_calls");
    expect(fromResponsesTerminalStatus({ status: "incomplete", incompleteReason: "max_output_tokens", hasToolCalls: false, hasTruncatedToolCall: true })).toBe("length");
  });

  it("non-stream completed tool call followed by incomplete/content_filter reports content_filter", async () => {
    const { json } = await runNonStream([
      { event: "response.created", data: { response: { id: "resp_cf1", status: "in_progress" } } },
      { event: "response.output_item.done", data: { output_index: 0, item: COMPLETE_TOOL_ITEM } },
      { event: "response.incomplete", data: { response: { id: "resp_cf1", status: "incomplete", incomplete_details: { reason: "content_filter" }, usage: TEST_USAGE } } },
    ]);
    expect(json.choices[0].finish_reason).toBe("content_filter");
  });
});

describe("Follow-up 2: embedded 401/403 upstream statuses are clamped to 502 (429 preserved)", () => {
  it.each([401, 403])("Responses failed event with embedded %i returns 502, avoiding auth-lock classification", async (embeddedStatus) => {
    const { result, appendLog, onRequestSuccess } = await runNonStream([
      { event: "response.created", data: { response: { id: "resp_e1", status: "in_progress" } } },
      { event: "response.failed", data: { response: { id: "resp_e1", status: "failed", error: { status: embeddedStatus, code: "upstream_auth", message: "inner gateway rejected" } } } },
    ]);
    expect(result.success).toBe(false);
    expect(result.status).toBe(502);
    expect(result.response.status).toBe(502);
    expect(onRequestSuccess).not.toHaveBeenCalled();
    expect(appendLog).toHaveBeenCalledWith({ status: "FAILED 502" });
    // 502 must not trigger the 2-minute 401/403 auth cooldown in checkFallbackError
    expect(checkFallbackError(result.status, result.error).cooldownMs).toBeLessThan(120000);
  });

  it("Responses failed event with embedded 429 preserves 429 for rate-limit backoff", async () => {
    const { result } = await runNonStream([
      { event: "response.failed", data: { response: { id: "resp_e2", status: "failed", error: { status: 429, message: "rate limit exceeded" } } } },
    ]);
    expect(result.status).toBe(429);
    expect(checkFallbackError(result.status, result.error).cooldownMs).toBeGreaterThan(0);
  });

  it.each([401, 403])("standard Chat SSE error chunk with embedded %i is clamped to 502", async (embeddedStatus) => {
    const rawBody = `data: ${JSON.stringify({ error: { status: embeddedStatus, message: "upstream rejected" } })}\n\ndata: [DONE]\n\n`;
    const { result } = await runNonStream([], { sourceFormat: FORMATS.OPENAI, targetFormat: FORMATS.OPENAI, rawBody });
    expect(result.success).toBe(false);
    expect(result.status).toBe(502);
    expect(result.response.status).toBe(502);
  });

  it("standard Chat SSE error chunk with embedded 429 preserves 429", async () => {
    const rawBody = `data: ${JSON.stringify({ error: { status: 429, message: "slow down" } })}\n\ndata: [DONE]\n\n`;
    const { result } = await runNonStream([], { sourceFormat: FORMATS.OPENAI, targetFormat: FORMATS.OPENAI, rawBody });
    expect(result.status).toBe(429);
  });
});

describe("Follow-up 3: non-stream custom_tool_call items surface as Chat tool_calls", () => {
  it("converts Responses custom_tool_call output items into Chat function tool_calls", async () => {
    const { json } = await runNonStream([
      { event: "response.created", data: { response: { id: "resp_ct1", status: "in_progress" } } },
      { event: "response.output_item.done", data: { output_index: 0, item: { type: "custom_tool_call", id: "ctc_1", call_id: "call_exec_1", name: "exec", input: "return await tools.shell({command: 'pwd'});" } } },
      { event: "response.completed", data: { response: { id: "resp_ct1", status: "completed", usage: TEST_USAGE } } },
    ]);
    expect(json.choices[0].message.tool_calls).toHaveLength(1);
    const call = json.choices[0].message.tool_calls[0];
    expect(call).toMatchObject({ id: "call_exec_1", type: "function", function: { name: "exec" } });
    expect(JSON.parse(call.function.arguments)).toEqual({ input: "return await tools.shell({command: 'pwd'});" });
    expect(json.choices[0].finish_reason).toBe("tool_calls");
  });
});
