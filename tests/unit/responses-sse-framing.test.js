/** SSE lines may end in CRLF, LF or CR. Every reader of a Responses stream must take all three. */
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
const { convertResponsesStreamToJson } = await import("../../open-sse/transformer/streamToJsonConverter.js");
const { GithubExecutor } = await import("../../open-sse/executors/github.js");
const codexImage = (await import("../../open-sse/handlers/imageProviders/codex.js")).default;

const ENDINGS = [["CRLF", "\r\n"], ["LF", "\n"], ["CR", "\r"]];
const MESSAGE = { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "grüße" }] };
const EVENTS = [
  ["response.created", { response: { id: "resp_1", status: "in_progress" } }],
  ["response.output_text.delta", { output_index: 0, delta: "grüße" }],
  ["response.output_item.done", { output_index: 0, item: MESSAGE }],
  ["response.completed", { response: { id: "resp_1", status: "completed", output: [MESSAGE] } }],
];

const stream = (eol, events = EVENTS) => events
  .map(([event, data]) => `event: ${event}${eol}data: ${JSON.stringify({ type: event, ...data })}${eol}${eol}`)
  .join("");

const bytesBody = (...chunks) => new ReadableStream({
  start(controller) {
    for (const chunk of chunks) controller.enqueue(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
    controller.close();
  },
});
const sse = (...chunks) => new Response(bytesBody(...chunks), { headers: { "Content-Type": "text/event-stream" } });

const NODE = "openai-compatible-responses-test";
async function chat(upstreamText, { client = "openai", streaming = false } = {}) {
  fetchMock.mockImplementation(async () => sse(upstreamText));
  const body = client === "responses"
    ? { input: [{ role: "user", content: [{ type: "input_text", text: "q" }] }] }
    : { messages: [{ role: "user", content: "q" }] };
  const result = await handleChatCore({
    body: { ...body, stream: streaming },
    modelInfo: { provider: NODE, model: "any-model" },
    credentials: { apiKey: "test-key", providerSpecificData: { apiType: "responses", baseUrl: "https://example.test/v1" } },
    connectionId: "test-connection",
    sourceFormatOverride: client === "responses" ? "openai-responses" : undefined,
  });
  return { status: result.status || result.response.status, text: await result.response.text() };
}

beforeEach(() => { fetchMock.mockReset(); });

describe.each(ENDINGS)("%s framed Responses stream", (name, eol) => {
  it(`test_json_reply_when_stream_uses_${name}_succeeds`, async () => {
    const sent = await chat(stream(eol));
    expect([sent.status, JSON.parse(sent.text).choices?.[0].message.content]).toEqual([200, "grüße"]);
  });

  it(`test_conversion_when_${name}_stream_is_cut_at_any_byte_is_complete`, async () => {
    const bytes = new TextEncoder().encode(stream(eol));
    const broken = [];
    for (let at = 1; at < bytes.length; at++) {
      const json = await convertResponsesStreamToJson(bytesBody(bytes.slice(0, at), bytes.slice(at)));
      if (json.status !== "completed" || json.output[0]?.content?.[0]?.text !== "grüße") broken.push(at);
    }
    expect(broken).toEqual([]);
  });

  it(`test_relayed_stream_when_${name}_is_recognised_as_complete`, async () => {
    const sent = await chat(stream(eol), { client: "responses", streaming: true });
    expect([sent.text.includes("response.completed"), sent.text.includes("response.failed")]).toEqual([true, false]);
  });

  it(`test_translated_stream_when_${name}_delivers_the_text_and_finishes`, async () => {
    const sent = await chat(stream(eol), { streaming: true });
    expect([sent.text.includes('"content":"grüße"'), sent.text.includes('"finish_reason":"stop"'), sent.text.includes('"error"')])
      .toEqual([true, true, false]);
  });

  it(`test_github_responses_endpoint_when_${name}_delivers_the_text`, async () => {
    fetchMock.mockImplementation(async () => sse(stream(eol)));
    const { response } = await new GithubExecutor().executeWithResponsesEndpoint({
      model: "any-model", body: { messages: [{ role: "user", content: "q" }] }, stream: true,
      credentials: { copilotToken: "test-token", accessToken: "test-token" },
    });
    expect(await response.text()).toContain('"content":"grüße"');
  });

  it(`test_codex_image_when_stream_uses_${name}_returns_the_image`, async () => {
    const events = [
      ["response.output_item.done", { output_index: 0, item: { type: "image_generation_call", result: "aW1n" } }],
      ["response.completed", { response: { status: "completed", output: [] } }],
    ];
    const result = await codexImage.parseResponse(sse(stream(eol, events)), {
      log: { info() {}, warn() {}, debug() {} }, streamToClient: false, requestBody: { input: [] },
    });
    expect(result.data[0].b64_json).toBe("aW1n");
  });
});
