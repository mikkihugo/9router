import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

const { FORMATS } = await import("../../open-sse/translator/formats.js");
const { handleForcedSSEToJson, normalizeEmbeddedUpstreamStatus } = await import("../../open-sse/handlers/chatCore/sseToJsonHandler.js");
const { createSSETransformStreamWithLogger } = await import("../../open-sse/utils/stream.js");
const { checkFallbackError } = await import("../../open-sse/services/accountFallback.js");

const TEST_USAGE = { input_tokens: 20, output_tokens: 40, total_tokens: 60 };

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

async function runNonStream(events, opts = {}) {
  const providerResponse = opts.rawBody !== undefined
    ? new Response(opts.rawBody, { headers: { "content-type": "text/event-stream" } })
    : sseResponse(events);
  const result = await handleForcedSSEToJson({
    providerResponse,
    sourceFormat: FORMATS.OPENAI,
    targetFormat: opts.targetFormat || FORMATS.OPENAI_RESPONSES,
    provider: opts.targetFormat === FORMATS.OPENAI ? "openai" : "muse",
    model: "test-model",
    body: { model: "test-model", messages: [{ role: "user", content: "hi" }] },
    stream: false,
    requestStartTime: Date.now(),
    connectionId: "test-connection",
    clientRawRequest: { endpoint: "/v1/chat/completions" },
    trackDone: vi.fn(),
    appendLog: vi.fn(),
    onRequestSuccess: vi.fn(async () => {}),
  });
  return { result, json: await result.response.json() };
}

async function runChatStream(events) {
  const out = sseResponse(events).body.pipeThrough(
    createSSETransformStreamWithLogger(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI, "muse", null, null, "test-model")
  );
  return (await readAll(out))
    .split("\n\n")
    .map((block) => block.match(/^data: (.+)$/m)?.[1])
    .filter((data) => data && data !== "[DONE]")
    .map((data) => JSON.parse(data));
}

function customToolEvents(deltas, fullInput) {
  return [
    { event: "response.created", data: { response: { id: "resp_ct", status: "in_progress" } } },
    { event: "response.output_item.added", data: { output_index: 0, item_id: "ctc_1", item: { type: "custom_tool_call", id: "ctc_1", call_id: "call_exec_1", name: "exec", input: "" } } },
    ...deltas.map((delta) => ({ event: "response.custom_tool_call_input.delta", data: { item_id: "ctc_1", delta } })),
    { event: "response.output_item.done", data: { output_index: 0, item_id: "ctc_1", item: { type: "custom_tool_call", id: "ctc_1", call_id: "call_exec_1", name: "exec", input: fullInput } } },
    { event: "response.completed", data: { response: { id: "resp_ct", status: "completed", usage: TEST_USAGE } } },
  ];
}

function collectStreamToolArgs(chunks) {
  return chunks
    .flatMap((c) => c.choices?.[0]?.delta?.tool_calls || [])
    .map((tc) => tc.function?.arguments || "")
    .join("");
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Follow-up 1: Qoder quota_error billing block keeps its 403 / 120s lock path", () => {
  it("exempts type quota_error from the embedded 403 clamp while keeping plain 403 clamped", () => {
    expect(normalizeEmbeddedUpstreamStatus(403, "quota_error")).toBe(403);
    expect(normalizeEmbeddedUpstreamStatus(403, "permission_error")).toBe(502);
    expect(normalizeEmbeddedUpstreamStatus(403)).toBe(502);
  });

  it("Qoder billing SSE error keeps 403 and the 120s account lock in checkFallbackError", async () => {
    const err = { status: 403, code: "qoder_billing_block", type: "quota_error", message: '{"code":"112","message":"Quota exhausted"}' };
    const rawBody = `data: ${JSON.stringify({ error: err })}\n\ndata: [DONE]\n\n`;
    const { result } = await runNonStream([], { targetFormat: FORMATS.OPENAI, rawBody });
    expect(result.status).toBe(403);
    expect(checkFallbackError(result.status, result.error).cooldownMs).toBe(120000);
  });
});

describe("Follow-up 2: streaming custom_tool_call arguments wrap as { input } JSON", () => {
  it("incremental stream deltas concatenate to the exact same arguments JSON as non-stream", async () => {
    const part1 = 'const msg = "hello";\n';
    const part2 = 'return msg + "\\\\ \\"quoted\\"";';
    const fullInput = part1 + part2;
    const chunks = await runChatStream(customToolEvents([part1, part2], fullInput));
    const streamArgs = collectStreamToolArgs(chunks);
    expect(streamArgs).toBe(JSON.stringify({ input: fullInput }));
    expect(JSON.parse(streamArgs)).toEqual({ input: fullInput });

    const { json } = await runNonStream(customToolEvents([], fullInput).filter((e) => e.event !== "response.output_item.added"));
    const nonStreamArgs = json.choices[0].message.tool_calls[0].function.arguments;
    expect(streamArgs).toBe(nonStreamArgs);
  });

  it("emits wrapped arguments on output_item.done when no input deltas arrived (including empty input)", async () => {
    const fullChunks = await runChatStream(customToolEvents([], "return 42;"));
    expect(collectStreamToolArgs(fullChunks)).toBe('{"input":"return 42;"}');

    const emptyChunks = await runChatStream(customToolEvents([], ""));
    expect(collectStreamToolArgs(emptyChunks)).toBe('{"input":""}');
  });
});

describe("Follow-up 3: stream [Error] chunk redacts credentials and never serializes raw error objects", () => {
  it("uses a category-safe message when response.failed error has no message", async () => {
    const chunks = await runChatStream([
      { event: "response.failed", data: { response: { id: "resp_err1", status: "failed", error: { code: "upstream_error", internal_trace: "secret-trace-do-not-leak" } } } },
    ]);
    const errorText = chunks.map((c) => c.choices?.[0]?.delta?.content || "").join("");
    expect(errorText).toContain("[Error]");
    expect(errorText).toContain("upstream_error");
    expect(errorText).not.toContain("secret-trace-do-not-leak");
  });

  it("redacts URL userinfo in streaming error messages", async () => {
    const chunks = await runChatStream([
      { event: "response.failed", data: { response: { id: "resp_err2", status: "failed", error: { code: "proxy_error", message: "connect failed via http://bob:hunter2@proxy.internal:8080" } } } },
    ]);
    const errorText = chunks.map((c) => c.choices?.[0]?.delta?.content || "").join("");
    expect(errorText).toContain("[Error]");
    expect(errorText).toContain("proxy.internal");
    expect(errorText).not.toContain("hunter2");
    expect(errorText).not.toContain("bob:");
  });
});

describe("Follow-up 4: non-string custom_tool_call input is JSON-stringified, not dropped", () => {
  it("preserves object and numeric custom inputs as JSON strings", async () => {
    const objInput = { command: "pwd", retries: 2 };
    const { json } = await runNonStream([
      { event: "response.output_item.done", data: { output_index: 0, item: { type: "custom_tool_call", id: "ctc_obj", call_id: "call_obj", name: "exec", input: objInput } } },
      { event: "response.completed", data: { response: { id: "resp_obj", status: "completed", usage: TEST_USAGE } } },
    ]);
    const args = JSON.parse(json.choices[0].message.tool_calls[0].function.arguments);
    expect(args).toEqual({ input: JSON.stringify(objInput) });
  });
});
