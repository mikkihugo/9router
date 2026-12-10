/**
 * Responses upstream → Chat/Claude clients: truncation, failure, reasoning and
 * token details must survive both the SSE→JSON path and the streaming path.
 */
import { describe, expect, it, vi } from "vitest";
import "../translator/registerAll.js";

const { saveUsageMock } = vi.hoisted(() => ({ saveUsageMock: vi.fn(async () => {}) }));
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: saveUsageMock,
}));

const { FORMATS } = await import("../../open-sse/translator/formats.js");
const { translateResponse, initState } = await import("../../open-sse/translator/index.js");
const { handleForcedSSEToJson } = await import("../../open-sse/handlers/chatCore/sseToJsonHandler.js");
const { isOpenAIResponsesTerminalEvent } = await import("../../open-sse/utils/responsesStreamHelpers.js");
const { extractUsage } = await import("../../open-sse/utils/usageTracking.js");

const MESSAGE = { type: "message", role: "assistant", content: [{ type: "output_text", text: "hello" }] };
const REASONING = { type: "reasoning", summary: [{ type: "summary_text", text: "think" }] };
const RAW_REASONING = { type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: "raw think" }] };
const CALL = { type: "function_call", call_id: "call_1", name: "weather", arguments: "{}" };
const USAGE = {
  input_tokens: 100, output_tokens: 20, total_tokens: 120,
  input_tokens_details: { cached_tokens: 64 }, output_tokens_details: { reasoning_tokens: 7 },
};

const response = (extra = {}) => ({ id: "resp_1", model: "served-model", status: "completed", usage: USAGE, ...extra });
const done = (items) => items.map((item, output_index) => ["response.output_item.done", { output_index, item }]);
const completed = (items) => [...done(items), ["response.completed", { response: response() }]];
const incomplete = (items, reason = "max_output_tokens") => [
  ...done(items),
  ["response.incomplete", { response: response({ status: "incomplete", incomplete_details: { reason } }) }],
];
const failed = [["response.failed", { response: response({ status: "failed", error: { message: "upstream exploded" } }) }]];

async function toJson(events, sourceFormat = FORMATS.OPENAI) {
  const sse = events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`).join("");
  const result = await handleForcedSSEToJson({
    providerResponse: new Response(sse, { headers: { "Content-Type": "text/event-stream" } }),
    sourceFormat, targetFormat: FORMATS.OPENAI_RESPONSES, provider: "codex", model: "asked-model",
    body: { messages: [] }, stream: false, connectionId: "c", trackDone() {}, appendLog() {},
  });
  return { result, body: await result.response.json() };
}

function toStream(events, clientFormat = FORMATS.OPENAI) {
  const state = initState(clientFormat);
  return events.flatMap(([type, data]) =>
    translateResponse(FORMATS.OPENAI_RESPONSES, clientFormat, { type, ...data }, state).filter(Boolean));
}

describe("SSE to JSON: truncation", () => {
  it.each([
    ["max_output_tokens", "length"],
    ["content_filter", "content_filter"],
  ])("test_finish_reason_when_incomplete_for_%s_is_%s", async (reason, finish) => {
    expect((await toJson(incomplete([MESSAGE], reason))).body.choices[0].finish_reason).toBe(finish);
  });

  it("test_finish_reason_when_a_tool_call_was_truncated_is_length", async () => {
    expect((await toJson(incomplete([CALL]))).body.choices[0].finish_reason).toBe("length");
  });

  it("test_stop_reason_when_claude_client_is_truncated_is_max_tokens", async () => {
    expect((await toJson(incomplete([MESSAGE]), FORMATS.CLAUDE)).body.stop_reason).toBe("max_tokens");
  });

  it("test_usage_when_truncated_is_reported", async () => {
    expect((await toJson(incomplete([MESSAGE]))).body.usage.prompt_tokens).toBe(100);
  });

  it("test_content_when_truncated_items_only_arrive_on_the_terminal_event_is_kept", async () => {
    const events = [["response.incomplete", { response: response({ status: "incomplete", output: [MESSAGE] }) }]];
    expect((await toJson(events)).body.choices[0].message.content).toBe("hello");
  });
});

describe("SSE to JSON: failure", () => {
  it.each([FORMATS.OPENAI, FORMATS.CLAUDE])("test_status_when_upstream_fails_for_%s_client_is_502_with_its_message", async (format) => {
    const { result, body } = await toJson(failed, format);
    expect([result.status, body.error.message]).toEqual([502, "upstream exploded"]);
  });

  it.each([
    ["nested", { error: { message: "rate limited" } }],
    ["flat", { message: "rate limited" }],
  ])("test_status_when_upstream_sends_only_a_%s_error_event_is_502", async (_shape, data) => {
    const { result, body } = await toJson([["error", data]]);
    expect([result.status, body.error.message]).toEqual([502, "rate limited"]);
  });

  it("test_responses_client_when_upstream_fails_receives_the_failed_object", async () => {
    const { body } = await toJson(failed, FORMATS.OPENAI_RESPONSES);
    expect([body.status, body.error.message]).toEqual(["failed", "upstream exploded"]);
  });
});

describe("SSE to JSON: reasoning, usage and model", () => {
  it("test_reasoning_when_claude_client_is_kept_beside_content", async () => {
    const { body } = await toJson(completed([REASONING, MESSAGE]), FORMATS.CLAUDE);
    expect(body.content[0]).toMatchObject({ type: "thinking", thinking: "think" });
  });

  it("test_reasoning_when_chat_reply_has_no_content_is_kept", async () => {
    expect((await toJson(incomplete([REASONING]))).body.choices[0].message.reasoning_content).toBe("think");
  });

  it("test_reasoning_when_given_as_reasoning_text_is_kept", async () => {
    expect((await toJson(completed([RAW_REASONING]))).body.choices[0].message.reasoning_content).toBe("raw think");
  });

  it("test_reasoning_when_chat_reply_has_content_is_omitted", async () => {
    expect((await toJson(completed([REASONING, MESSAGE]))).body.choices[0].message).not.toHaveProperty("reasoning_content");
  });

  it("test_usage_when_details_are_reported_keeps_cached_and_reasoning_tokens", async () => {
    expect((await toJson(completed([MESSAGE]))).body.usage).toEqual({
      prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
      prompt_tokens_details: { cached_tokens: 64 }, completion_tokens_details: { reasoning_tokens: 7 },
    });
  });

  it("test_recorded_usage_when_details_are_reported_includes_the_cached_tokens", async () => {
    saveUsageMock.mockClear();
    await toJson(completed([MESSAGE]));
    expect(saveUsageMock.mock.calls[0][0].tokens).toMatchObject({ cached_tokens: 64, reasoning_tokens: 7 });
  });

  it("test_model_when_upstream_names_one_is_reported", async () => {
    expect((await toJson(completed([MESSAGE]))).body.model).toBe("served-model");
  });
});

describe("streaming", () => {
  it.each([
    ["max_output_tokens", "length"],
    ["content_filter", "content_filter"],
  ])("test_stream_finish_reason_when_incomplete_for_%s_is_%s", (reason, finish) => {
    expect(toStream(incomplete([MESSAGE], reason)).at(-1).choices[0].finish_reason).toBe(finish);
  });

  it("test_stream_stop_reason_when_claude_client_is_truncated_is_max_tokens", () => {
    const delta = toStream(incomplete([MESSAGE]), FORMATS.CLAUDE).find((e) => e.type === "message_delta");
    expect(delta?.delta.stop_reason).toBe("max_tokens");
  });

  it("test_stream_usage_when_details_are_reported_keeps_reasoning_tokens", () => {
    expect(toStream(completed([MESSAGE])).at(-1).usage.completion_tokens_details).toEqual({ reasoning_tokens: 7 });
  });

  it("test_stream_reasoning_when_sent_as_reasoning_text_reaches_the_client", () => {
    const chunks = toStream([["response.reasoning_text.delta", { delta: "raw think" }]]);
    expect(chunks[0]?.choices[0].delta.reasoning_content).toBe("raw think");
  });

  it("test_stream_reasoning_when_both_kinds_arrive_is_not_duplicated", () => {
    const chunks = toStream([
      ["response.reasoning_summary_text.delta", { delta: "think" }],
      ["response.reasoning_text.delta", { delta: "think" }],
    ]);
    expect(chunks.map((c) => c.choices[0].delta.reasoning_content).join("")).toBe("think");
  });

  it("test_terminal_check_when_event_is_response_incomplete_is_true", () => {
    expect(isOpenAIResponsesTerminalEvent("response.incomplete", { type: "response.incomplete" })).toBe(true);
  });

  it("test_logged_usage_when_stream_ends_incomplete_is_extracted", () => {
    const [type, data] = incomplete([]).at(-1);
    expect(extractUsage({ type, ...data })?.prompt_tokens).toBe(100);
  });
});

describe("terminal output beside completed items", () => {
  const PARTIAL = { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "partial" }] };
  const THOUGHT = { ...REASONING, id: "rs_1" };
  const cutOff = (doneItems, output) => [
    ...done(doneItems),
    ["response.incomplete", { response: response({ status: "incomplete", output }) }],
  ];

  it("test_partial_item_when_only_on_the_terminal_event_is_kept_beside_done_items", async () => {
    const { body } = await toJson(cutOff([THOUGHT], [THOUGHT, PARTIAL]));
    expect(body.choices[0].message.content).toBe("partial");
  });

  it.each([
    ["with ids", [THOUGHT, PARTIAL]],
    ["without ids", [{ ...THOUGHT, id: "" }, { ...PARTIAL, id: "" }]],
  ])("test_items_when_repeated_on_the_terminal_event_%s_are_not_doubled", async (_label, items) => {
    const { body } = await toJson(cutOff(items, items), FORMATS.OPENAI_RESPONSES);
    expect(body.output).toEqual(items);
  });

  it("test_item_when_terminal_output_omits_an_earlier_one_is_matched_by_id", async () => {
    const { body } = await toJson(cutOff([THOUGHT, PARTIAL], [PARTIAL]), FORMATS.OPENAI_RESPONSES);
    expect(body.output).toEqual([THOUGHT, PARTIAL]);
  });
});

describe("translator failure chunk (also used by the GitHub and Zed executors)", () => {
  it.each([
    ["response.failed", { response: { error: { message: "boom" } } }, "boom"],
    ["error", { message: "boom" }, "boom"],
    ["response.failed", { response: {} }, "Upstream response failed"],
  ])("test_chunk_when_upstream_sends_%s_is_an_error_not_content", (type, data, message) => {
    const [chunk] = toStream([[type, data]]);
    expect({ choices: chunk?.choices, message: chunk?.error?.message }).toEqual({ choices: undefined, message });
  });
});

describe("same item on done and on the terminal event", () => {
  const message = (text, id = "msg_1") => ({ type: "message", id, role: "assistant", content: [{ type: "output_text", text }] });
  const call = (args) => ({ type: "function_call", id: "fc_1", call_id: "call_1", name: "weather", arguments: args });
  const turn = (doneItem, terminalItem) => [
    ...done([doneItem]),
    ["response.incomplete", { response: response({ status: "incomplete", output: [terminalItem] }) }],
  ];
  const output = async (doneItem, terminalItem) =>
    (await toJson(turn(doneItem, terminalItem), FORMATS.OPENAI_RESPONSES)).body.output;

  it.each([
    ["a message", message("par"), message("partial and more")],
    ["a message without ids", message("par", ""), message("partial and more", "")],
    ["a tool call", call("{}"), call('{"city":"Oslo"}')],
  ])("test_%s_when_the_terminal_copy_is_fuller_keeps_that_one", async (_kind, early, late) => {
    expect(await output(early, late)).toEqual([late]);
  });

  it("test_item_when_the_done_copy_is_fuller_keeps_that_one", async () => {
    expect(await output(message("complete text"), message(""))).toEqual([message("complete text")]);
  });

  it("test_fields_when_only_the_done_copy_has_them_survive_the_fuller_copy", async () => {
    const early = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "blob" };
    const late = { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "a long enough summary" }] };
    expect(await output(early, late)).toEqual([{ ...early, ...late }]);
  });
});
