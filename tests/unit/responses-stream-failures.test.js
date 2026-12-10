/**
 * A Responses upstream that fails or stops early must reach the client as an
 * error, never as a finished answer. Drives handleChatCore with only the
 * upstream fetch mocked, through an openai-compatible Responses node.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import "../translator/registerAll.js";

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock("../../open-sse/utils/proxyFetch.js", async (importOriginal) => ({
  ...(await importOriginal()),
  proxyAwareFetch: fetchMock,
}));
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
const { peekStreamForContent } = await import("../../open-sse/services/emptyFailover.js");

const RESPONSES_NODE = "openai-compatible-responses-test";
const CHAT_NODE = "openai-compatible-chat-test";
const REASON = "upstream exploded";

const CREATED = ["response.created", { response: { id: "resp_1", created_at: 1, status: "in_progress" } }];
const TEXT = ["response.output_text.delta", { output_index: 0, delta: "partial" }];
const MESSAGE = { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "partial" }] };
const ITEM_DONE = ["response.output_item.done", { output_index: 0, item: MESSAGE }];
const COMPLETED = ["response.completed", { response: { id: "resp_1", status: "completed", output: [MESSAGE], usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } } }];
const FAILED = ["response.failed", { response: { id: "resp_1", status: "failed", error: { message: REASON } } }];

const frame = ([event, data], { eventLine = true } = {}) =>
  `${eventLine ? `event: ${event}\n` : ""}data: ${JSON.stringify({ type: event, ...data })}\n\n`;
const frames = (events, options) => events.map((event) => frame(event, options)).join("");

// Upstream bodies that must all be reported as failures.
const FAILURES = {
  "response.failed": frames([CREATED, FAILED]),
  "response.failed without an error object": frames([CREATED, ["response.failed", { response: { status: "failed" } }]]),
  "flat error event": frames([CREATED, ["error", { code: "server_error", message: REASON }]]),
  "untyped error data": `${frame(CREATED)}data: ${JSON.stringify({ error: { message: REASON } })}\n\n`,
  "end of stream after response.created": frames([CREATED]),
  "end of stream after partial text": frames([CREATED, TEXT]),
  "DONE after partial text": `${frames([CREATED, TEXT])}data: [DONE]\n\n`,
  "an empty body": "",
};

const CLIENTS = {
  openai: { body: { messages: [{ role: "user", content: "q" }] } },
  claude: { body: { max_tokens: 16, messages: [{ role: "user", content: "q" }] }, sourceFormatOverride: "claude" },
  antigravity: { body: { userAgent: "antigravity", request: { contents: [{ role: "user", parts: [{ text: "q" }] }] } } },
  responses: { body: { input: [{ role: "user", content: [{ type: "input_text", text: "q" }] }] }, sourceFormatOverride: "openai-responses" },
};

const sse = (text) => new Response(text, { status: 200, headers: { "Content-Type": "text/event-stream" } });

async function send(client, upstreamText, { stream = true, provider = RESPONSES_NODE } = {}) {
  fetchMock.mockImplementation(async () => sse(upstreamText));
  const { body, sourceFormatOverride } = CLIENTS[client];
  const onRequestSuccess = vi.fn();
  const result = await handleChatCore({
    body: structuredClone({ ...body, stream }),
    modelInfo: { provider, model: "any-model" },
    credentials: { apiKey: "test-key", providerSpecificData: { apiType: provider === CHAT_NODE ? "chat" : "responses", baseUrl: "https://example.test/v1" } },
    connectionId: "test-connection",
    sourceFormatOverride,
    onRequestSuccess,
  });
  const status = result.status || result.response.status;
  return { status, text: await result.response.text(), onRequestSuccess };
}

const payloads = (text) => text.split("\n")
  .filter((line) => line.startsWith("data:") && !line.includes("[DONE]"))
  .map((line) => JSON.parse(line.slice(5)));

// What a client SDK would take for a successful end of turn.
const finishedNormally = (text) => payloads(text).some((p) =>
  p.choices?.[0]?.finish_reason
  || p.delta?.stop_reason
  || p.type === "message_stop"
  || p.response?.candidates?.[0]?.finishReason
  || p.type === "response.completed");

beforeEach(() => { fetchMock.mockReset(); });

describe("JSON reply: stream without a usable end", () => {
  it.each(["openai", "claude", "responses"])("test_status_when_%s_client_gets_a_cut_stream_is_502", async (client) => {
    const sent = await send(client, frames([CREATED]), { stream: false });
    expect([sent.status, JSON.parse(sent.text).error.message]).toEqual([502, expect.stringMatching(/terminal/)]);
  });

  it("test_success_callback_when_stream_is_cut_is_not_called", async () => {
    const sent = await send("openai", frames([CREATED, ITEM_DONE]), { stream: false });
    expect(sent.onRequestSuccess).not.toHaveBeenCalled();
  });

  it("test_status_when_error_data_has_no_type_reports_its_message", async () => {
    const sent = await send("openai", FAILURES["untyped error data"], { stream: false });
    expect([sent.status, JSON.parse(sent.text).error.message]).toEqual([502, REASON]);
  });

  it("test_data_only_frames_when_stream_is_complete_succeed", async () => {
    const sent = await send("openai", frames([CREATED, ITEM_DONE, COMPLETED], { eventLine: false }), { stream: false });
    expect([sent.status, JSON.parse(sent.text).choices?.[0].message.content]).toEqual([200, "partial"]);
  });
});

describe.each(["openai", "claude", "antigravity"])("streaming %s client", (client) => {
  it.each(Object.keys(FAILURES))("test_stream_when_upstream_sends_%s_ends_in_an_error", async (failure) => {
    const sent = await send(client, FAILURES[failure]);
    expect({
      hasError: payloads(sent.text).some((p) => typeof p.error?.message === "string"),
      finishedNormally: finishedNormally(sent.text),
      hasErrorAsText: sent.text.includes("[Error]"),
    }).toEqual({ hasError: true, finishedNormally: false, hasErrorAsText: false });
  });

  it("test_stream_when_upstream_completes_finishes_normally", async () => {
    const sent = await send(client, frames([CREATED, TEXT, ITEM_DONE, COMPLETED]));
    expect([finishedNormally(sent.text), payloads(sent.text).some((p) => p.error)]).toEqual([true, false]);
  });

  it("test_stream_when_terminal_event_has_no_trailing_newline_finishes_normally", async () => {
    const sent = await send(client, frames([CREATED, TEXT, ITEM_DONE, COMPLETED]).trimEnd());
    expect(payloads(sent.text).some((p) => p.error)).toBe(false);
  });
});

describe("error frame shape per client", () => {
  it("test_claude_error_when_sent_is_an_error_event", async () => {
    const sent = await send("claude", FAILURES["response.failed"]);
    expect(sent.text).toMatch(/event: error\ndata: \{"type":"error","error":\{"message":"upstream exploded"/);
  });

  it("test_gemini_family_error_when_sent_is_google_shaped_without_done", async () => {
    const sent = await send("antigravity", FAILURES["response.failed"]);
    expect([payloads(sent.text).at(-1).error, sent.text.includes("[DONE]")])
      .toEqual([{ code: 502, message: REASON, status: "UNAVAILABLE" }, false]);
  });

  it.each(["openai", "claude"])("test_combo_peek_when_%s_stream_fails_before_content_sees_it_as_empty", async (client) => {
    const sent = await send(client, FAILURES["response.failed"]);
    expect((await peekStreamForContent(new Response(sent.text).body)).outcome).toBe("empty");
  });
});

describe("native Responses client keeps its own events", () => {
  it("test_failed_stream_when_passed_through_is_unchanged", async () => {
    const sent = await send("responses", FAILURES["response.failed"]);
    expect(sent.text.split("\n").filter((line) => line.startsWith("event:")))
      .toEqual(["event: response.created", "event: response.failed"]);
  });
});

describe("chat upstream that sends an error frame mid-stream", () => {
  const chatError = `data: ${JSON.stringify({ id: "chatcmpl-12345678", choices: [{ index: 0, delta: { content: "partial" } }] })}\n\n`
    + `data: ${JSON.stringify({ error: { message: REASON } })}\n\ndata: [DONE]\n\n`;

  it("test_claude_client_when_chat_upstream_errors_gets_an_error_event", async () => {
    const sent = await send("claude", chatError, { provider: CHAT_NODE });
    expect([sent.text.includes("event: error"), finishedNormally(sent.text)]).toEqual([true, false]);
  });

  it("test_responses_client_when_chat_upstream_errors_gets_response_failed", async () => {
    const sent = await send("responses", chatError, { provider: CHAT_NODE });
    expect([sent.text.includes("event: response.failed"), finishedNormally(sent.text)]).toEqual([true, false]);
  });
});

describe("deferred completion after a failure", () => {
  const PAST_THE_COMPLETION_TIMER_MS = 3500;

  it("test_responses_client_when_chat_upstream_stalls_after_an_error_gets_no_completion", async () => {
    // finish_reason without usage defers response.completed; the error follows
    // and the upstream then stays open.
    const body = `data: ${JSON.stringify({ id: "chatcmpl-12345678", choices: [{ index: 0, delta: { content: "partial" }, finish_reason: "stop" }] })}\n\n`
      + `data: ${JSON.stringify({ error: { message: REASON } })}\n\n`;
    fetchMock.mockImplementation(async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(body)); },
    }), { headers: { "Content-Type": "text/event-stream" } }));
    const result = await handleChatCore({
      body: structuredClone({ ...CLIENTS.responses.body, stream: true }),
      modelInfo: { provider: CHAT_NODE, model: "any-model" },
      credentials: { apiKey: "test-key", providerSpecificData: { apiType: "chat", baseUrl: "https://example.test/v1" } },
      connectionId: "test-connection",
      sourceFormatOverride: "openai-responses",
    });

    const reader = result.response.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const deadline = new Promise((resolve) => setTimeout(() => resolve(null), PAST_THE_COMPLETION_TIMER_MS));
    for (;;) {
      const read = await Promise.race([reader.read(), deadline]);
      if (!read || read.done) break;
      text += decoder.decode(read.value, { stream: true });
    }
    await reader.cancel();
    expect([text.includes("event: response.failed"), text.includes("event: response.completed")]).toEqual([true, false]);
  }, 10000);
});
