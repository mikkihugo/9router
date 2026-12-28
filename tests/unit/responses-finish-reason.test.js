import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

const { FORMATS } = await import("../../open-sse/translator/formats.js");
const { handleForcedSSEToJson } = await import("../../open-sse/handlers/chatCore/sseToJsonHandler.js");
const { createSSETransformStreamWithLogger } = await import("../../open-sse/utils/stream.js");

const VALID_FINISH_REASONS = new Set(["stop", "length", "tool_calls", "content_filter", "function_call"]);
const TEST_USAGE = { input_tokens: 12, output_tokens: 200, total_tokens: 212 };

function responsesSseResponse(events) {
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

async function runNonStream(events) {
  const result = await handleForcedSSEToJson({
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
    trackDone: vi.fn(),
    appendLog: vi.fn(),
  });
  expect(result.success).toBe(true);
  return result.response.json();
}

async function runStream(events) {
  const reader = responsesSseResponse(events).body.pipeThrough(
    createSSETransformStreamWithLogger(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI, "muse", null, null, "muse-spark-1.3")
  ).getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return (text + decoder.decode())
    .split("\n\n")
    .map((block) => block.match(/^data: (.+)$/m)?.[1])
    .filter((data) => data && data !== "[DONE]")
    .map((data) => JSON.parse(data));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Responses to OpenAI finish_reason mapping (non-stream forced-SSE)", () => {
  it("maps incomplete/max_output_tokens to finish_reason length instead of leaking in_progress", async () => {
    const json = await runNonStream([
      { event: "response.created", data: { response: { id: "resp_1", status: "in_progress" } } },
      { event: "response.incomplete", data: { response: { id: "resp_1", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [], usage: TEST_USAGE } } },
    ]);
    expect(json.choices[0].finish_reason).toBe("length");
  });

  it("maps incomplete/content_filter to finish_reason content_filter", async () => {
    const json = await runNonStream([
      { event: "response.created", data: { response: { id: "resp_2", status: "in_progress" } } },
      { event: "response.incomplete", data: { response: { id: "resp_2", status: "incomplete", incomplete_details: { reason: "content_filter" }, output: [], usage: TEST_USAGE } } },
    ]);
    expect(json.choices[0].finish_reason).toBe("content_filter");
  });

  it("maps unknown incomplete reason to stop and warns with category only (no content)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const secretText = "sensitive-assistant-output-do-not-log";
    const json = await runNonStream([
      { event: "response.created", data: { response: { id: "resp_3", status: "in_progress" } } },
      { event: "response.output_item.done", data: { output_index: 0, item: { type: "message", role: "assistant", content: [{ type: "output_text", text: secretText }] } } },
      { event: "response.incomplete", data: { response: { id: "resp_3", status: "incomplete", incomplete_details: { reason: "upstream_pause" }, output: [], usage: TEST_USAGE } } },
    ]);
    expect(json.choices[0].finish_reason).toBe("stop");
    expect(VALID_FINISH_REASONS.has(json.choices[0].finish_reason)).toBe(true);
    expect(warn).toHaveBeenCalled();
    const logged = warn.mock.calls.flat().join(" ");
    expect(logged).toContain("upstream_pause");
    expect(logged).not.toContain(secretText);
  });

  it("keeps completed with tool calls as finish_reason tool_calls", async () => {
    const json = await runNonStream([
      { event: "response.created", data: { response: { id: "resp_4", status: "in_progress" } } },
      { event: "response.output_item.done", data: { output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "shell", arguments: "{}" } } },
      { event: "response.completed", data: { response: { id: "resp_4", status: "completed", output: [], usage: TEST_USAGE } } },
    ]);
    expect(json.choices[0].finish_reason).toBe("tool_calls");
  });
});

describe("Responses to OpenAI finish_reason mapping (streaming translator)", () => {
  it("maps incomplete/max_output_tokens stream to final finish_reason length", async () => {
    const chunks = await runStream([
      { event: "response.created", data: { response: { id: "resp_5", status: "in_progress" } } },
      { event: "response.output_text.delta", data: { delta: "partial" } },
      { event: "response.incomplete", data: { response: { id: "resp_5", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, usage: TEST_USAGE } } },
    ]);
    const finishChunk = chunks.find((c) => c.choices?.[0]?.finish_reason);
    expect(finishChunk.choices[0].finish_reason).toBe("length");
    expect(finishChunk.usage).toBeDefined();
  });

  it("maps incomplete/content_filter stream to final finish_reason content_filter", async () => {
    const chunks = await runStream([
      { event: "response.created", data: { response: { id: "resp_6", status: "in_progress" } } },
      { event: "response.incomplete", data: { response: { id: "resp_6", status: "incomplete", incomplete_details: { reason: "content_filter" }, usage: TEST_USAGE } } },
    ]);
    const finishChunk = chunks.find((c) => c.choices?.[0]?.finish_reason);
    expect(finishChunk.choices[0].finish_reason).toBe("content_filter");
  });

  it("maps unknown incomplete reason stream to stop and warns with category only", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const secretText = "private-delta-content-do-not-log";
    const chunks = await runStream([
      { event: "response.created", data: { response: { id: "resp_7", status: "in_progress" } } },
      { event: "response.output_text.delta", data: { delta: secretText } },
      { event: "response.incomplete", data: { response: { id: "resp_7", status: "incomplete", incomplete_details: { reason: "upstream_pause" }, usage: TEST_USAGE } } },
    ]);
    const finishChunk = chunks.find((c) => c.choices?.[0]?.finish_reason);
    expect(finishChunk.choices[0].finish_reason).toBe("stop");
    expect(warn).toHaveBeenCalled();
    const logged = warn.mock.calls.flat().join(" ");
    expect(logged).toContain("upstream_pause");
    expect(logged).not.toContain(secretText);
  });
});
