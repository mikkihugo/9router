/** A JSON reply ends at the upstream's terminal event, not when the connection does. */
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

const NODE = "openai-compatible-responses-test";
const USAGE = { input_tokens: 3, output_tokens: 1, total_tokens: 4 };
const MESSAGE = { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] };
const frame = (event, data) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;
const CREATED = frame("response.created", { response: { id: "resp_1", status: "in_progress" } });
const FAILED = frame("response.failed", { response: { id: "resp_1", status: "failed", usage: USAGE, error: { message: "boom" } } });
const ERROR = frame("error", { code: "server_error", message: "boom" });
const COMPLETED = frame("response.completed", { response: { id: "resp_1", status: "completed", output: [MESSAGE], usage: USAGE } });
const INCOMPLETE = frame("response.incomplete", { response: { id: "resp_1", status: "incomplete", output: [MESSAGE], usage: USAGE } });

const LIMIT_MS = 4000;
const LATER_MS = 100;

/** Upstream that sends each part after a short pause, then stays open. */
function openUpstream(parts) {
  const state = { cancelled: false };
  let next = 0;
  const body = new ReadableStream({
    async pull(controller) {
      if (next >= parts.length) return new Promise(() => {});
      if (next > 0) await new Promise((resolve) => setTimeout(resolve, LATER_MS));
      controller.enqueue(new TextEncoder().encode(parts[next++]));
      return undefined;
    },
    cancel() { state.cancelled = true; },
  });
  fetchMock.mockImplementation(async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }));
  return state;
}

async function jsonReply(client = "openai") {
  const body = client === "responses"
    ? { input: [{ role: "user", content: [{ type: "input_text", text: "q" }] }] }
    : { messages: [{ role: "user", content: "q" }] };
  const run = (async () => {
    const result = await handleChatCore({
      body: { ...body, stream: false },
      modelInfo: { provider: NODE, model: "any-model" },
      credentials: { apiKey: "test-key", providerSpecificData: { apiType: "responses", baseUrl: "https://example.test/v1" } },
      connectionId: "test-connection",
      sourceFormatOverride: client === "responses" ? "openai-responses" : undefined,
    });
    return { status: result.status || result.response.status, body: await result.response.json() };
  })();
  const hung = new Promise((resolve) => setTimeout(() => resolve({ status: "still waiting", body: {} }), LIMIT_MS));
  return Promise.race([run, hung]);
}

beforeEach(() => { fetchMock.mockReset(); });

describe("JSON reply while the upstream stays open", () => {
  it.each([
    ["response.completed", [CREATED + COMPLETED], 200],
    ["response.incomplete", [CREATED + INCOMPLETE], 200],
    ["response.failed", [CREATED + FAILED], 502],
    ["a bare error event", [CREATED + ERROR], 502],
  ])("test_reply_when_upstream_sends_%s_arrives_and_cancels_the_upstream", async (_label, parts, status) => {
    const state = openUpstream(parts);
    const reply = await jsonReply();
    expect([reply.status, state.cancelled]).toEqual([status, true]);
  }, 10000);

  // Needs 7bacda5d (wait for response.failed after a bare error event), not ported yet.
  it.skip("test_payload_when_response_failed_follows_an_error_in_a_later_read_is_kept", async () => {
    openUpstream([CREATED + ERROR, FAILED]);
    const reply = await jsonReply("responses");
    expect([reply.body.status, reply.body.usage?.total_tokens]).toEqual(["failed", 4]);
  }, 10000);
});
