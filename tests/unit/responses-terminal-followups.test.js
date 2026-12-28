import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

const { FORMATS } = await import("../../open-sse/translator/formats.js");
const { handleForcedSSEToJson } = await import("../../open-sse/handlers/chatCore/sseToJsonHandler.js");
const { createSSETransformStreamWithLogger } = await import("../../open-sse/utils/stream.js");
const { fromResponsesTerminalStatus } = await import("../../open-sse/translator/concerns/finishReason.js");

const TEST_USAGE = { input_tokens: 20, output_tokens: 200, total_tokens: 220 };
const COMPLETE_TOOL_ITEM = {
  type: "function_call",
  id: "fc_1",
  call_id: "call_1",
  name: "shell",
  arguments: '{"cmd":"ls"}',
  status: "completed",
};

function responsesSseResponse(events, { withDone = true } = {}) {
  const encoder = new TextEncoder();
  const raw = events
    .map(({ event, data }) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`)
    .join("") + (withDone ? "data: [DONE]\n\n" : "");
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(raw));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}

async function readAll(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

function parseChatChunks(text) {
  return text
    .split("\n\n")
    .map((block) => block.match(/^data: (.+)$/m)?.[1])
    .filter((data) => data && data !== "[DONE]")
    .map((data) => JSON.parse(data));
}

function forcedSseContext(events) {
  const appendLog = vi.fn();
  const onRequestSuccess = vi.fn(async () => {});
  const trackDone = vi.fn();
  return {
    appendLog,
    onRequestSuccess,
    trackDone,
    options: {
      providerResponse: responsesSseResponse(events),
      sourceFormat: FORMATS.OPENAI,
      targetFormat: FORMATS.OPENAI_RESPONSES,
      provider: "muse",
      model: "muse-spark-1.3",
      body: { model: "muse-spark-1.3", messages: [{ role: "user", content: "hi" }] },
      stream: false,
      requestStartTime: Date.now(),
      connectionId: "test-connection",
      clientRawRequest: { endpoint: "/v1/chat/completions" },
      trackDone,
      appendLog,
      onRequestSuccess,
    },
  };
}

async function runNonStream(events) {
  const ctx = forcedSseContext(events);
  const result = await handleForcedSSEToJson(ctx.options);
  return { ...ctx, result, json: await result.response.json() };
}

async function runChatStream(events, opts) {
  const upstream = responsesSseResponse(events, opts);
  const out = upstream.body.pipeThrough(
    createSSETransformStreamWithLogger(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI, "muse", null, null, "muse-spark-1.3")
  );
  return parseChatChunks(await readAll(out));
}

async function runResponsesPassthrough(events, opts) {
  const upstream = responsesSseResponse(events, opts);
  const out = upstream.body.pipeThrough(
    createSSETransformStreamWithLogger(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI_RESPONSES, "muse", null, null, "muse-spark-1.3")
  );
  return readAll(out);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Follow-up 1: complete vs truncated tool calls on response.incomplete", () => {
  it("fromResponsesTerminalStatus prefers tool_calls when complete tool calls exist on incomplete/unknown reasons", () => {
    expect(fromResponsesTerminalStatus({ status: "incomplete", incompleteReason: "max_output_tokens", hasToolCalls: true })).toBe("tool_calls");
    expect(fromResponsesTerminalStatus({ status: "incomplete", incompleteReason: "novel_reason", hasToolCalls: true })).toBe("tool_calls");
    expect(fromResponsesTerminalStatus({ status: "incomplete", incompleteReason: "max_output_tokens", hasToolCalls: false, hasTruncatedToolCall: true })).toBe("length");
  });

  it("non-stream returns tool_calls when a complete function_call precedes incomplete/max_output_tokens", async () => {
    const { json } = await runNonStream([
      { event: "response.created", data: { response: { id: "resp_c1", status: "in_progress" } } },
      { event: "response.output_item.done", data: { output_index: 0, item: COMPLETE_TOOL_ITEM } },
      { event: "response.incomplete", data: { response: { id: "resp_c1", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, usage: TEST_USAGE } } },
    ]);
    expect(json.choices[0].message.tool_calls).toHaveLength(1);
    expect(json.choices[0].finish_reason).toBe("tool_calls");
  });

  it("non-stream never pairs stop with tool_calls on an unknown incomplete reason", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { json } = await runNonStream([
      { event: "response.created", data: { response: { id: "resp_c2", status: "in_progress" } } },
      { event: "response.output_item.done", data: { output_index: 0, item: COMPLETE_TOOL_ITEM } },
      { event: "response.incomplete", data: { response: { id: "resp_c2", status: "incomplete", incomplete_details: { reason: "novel_reason" }, usage: TEST_USAGE } } },
    ]);
    expect(json.choices[0].message.tool_calls).toHaveLength(1);
    expect(json.choices[0].finish_reason).toBe("tool_calls");
  });

  it("stream returns tool_calls when all started tool calls reached output_item.done before incomplete", async () => {
    const chunks = await runChatStream([
      { event: "response.created", data: { response: { id: "resp_s1", status: "in_progress" } } },
      { event: "response.output_item.added", data: { output_index: 0, item_id: "fc_1", item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "shell" } } },
      { event: "response.function_call_arguments.delta", data: { item_id: "fc_1", delta: '{"cmd":"ls"}' } },
      { event: "response.output_item.done", data: { output_index: 0, item_id: "fc_1", item: COMPLETE_TOOL_ITEM } },
      { event: "response.incomplete", data: { response: { id: "resp_s1", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, usage: TEST_USAGE } } },
    ]);
    const finishChunk = chunks.find((c) => c.choices?.[0]?.finish_reason);
    expect(finishChunk.choices[0].finish_reason).toBe("tool_calls");
  });

  it("stream returns length when max_output_tokens cuts a tool call's arguments mid-way", async () => {
    const chunks = await runChatStream([
      { event: "response.created", data: { response: { id: "resp_s2", status: "in_progress" } } },
      { event: "response.output_item.added", data: { output_index: 0, item_id: "fc_2", item: { type: "function_call", id: "fc_2", call_id: "call_2", name: "shell" } } },
      { event: "response.function_call_arguments.delta", data: { item_id: "fc_2", delta: '{"cmd":"l' } },
      { event: "response.incomplete", data: { response: { id: "resp_s2", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, usage: TEST_USAGE } } },
    ]);
    const finishChunk = chunks.find((c) => c.choices?.[0]?.finish_reason);
    expect(finishChunk.choices[0].finish_reason).toBe("length");
  });
});

describe("Follow-up 2: non-stream response.failed surfaces an OpenAI-shaped error", () => {
  it("returns HTTP 502 with the upstream error message instead of HTTP 200 + stop", async () => {
    const ctx = forcedSseContext([
      { event: "response.created", data: { response: { id: "resp_f1", status: "in_progress" } } },
      { event: "response.failed", data: { response: { id: "resp_f1", status: "failed", error: { code: "server_error", message: "Model overloaded" }, usage: TEST_USAGE } } },
    ]);
    const result = await handleForcedSSEToJson(ctx.options);
    expect(result.success).toBe(false);
    expect(result.status).toBe(502);
    expect(result.response.status).toBe(502);
    const json = await result.response.json();
    expect(json.error).toMatchObject({ message: "Model overloaded", type: "server_error" });
    expect(ctx.onRequestSuccess).not.toHaveBeenCalled();
    expect(ctx.appendLog).toHaveBeenCalledWith({ status: "FAILED 502" });
  });

  it("never dumps raw error objects and strips URL credentials from error messages", async () => {
    const leaked = await runNonStream([
      { event: "response.created", data: { response: { id: "resp_f2", status: "in_progress" } } },
      { event: "response.failed", data: { response: { id: "resp_f2", status: "failed", error: { code: "rate_limit_exceeded", internal_trace: "secret-trace-do-not-leak" } } } },
    ]);
    expect(leaked.result.status).toBe(502);
    expect(JSON.stringify(leaked.json)).not.toContain("secret-trace-do-not-leak");
    expect(leaked.json.error.message).toContain("rate_limit_exceeded");

    const credentialed = await runNonStream([
      { event: "error", data: { code: "proxy_error", message: "connect failed via http://alice:s3cr3t@proxy.internal:8080" } },
    ]);
    expect(credentialed.result.status).toBe(502);
    expect(JSON.stringify(credentialed.json)).not.toContain("s3cr3t");
    expect(credentialed.json.error.message).toContain("proxy.internal");
  });
});

describe("Follow-up 3: response.incomplete terminates Responses passthrough", () => {
  it.each([
    ["with [DONE]", { withDone: true }],
    ["on clean stream close without [DONE]", { withDone: false }],
  ])("does not append synthetic response.failed after response.incomplete (%s)", async (_label, opts) => {
    const text = await runResponsesPassthrough([
      { event: "response.created", data: { response: { id: "resp_p1", status: "in_progress" } } },
      { event: "response.output_text.delta", data: { delta: "partial" } },
      { event: "response.incomplete", data: { response: { id: "resp_p1", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, usage: TEST_USAGE } } },
    ], opts);
    expect(text).toContain("event: response.incomplete");
    expect(text).not.toContain("event: response.failed");
  });
});
