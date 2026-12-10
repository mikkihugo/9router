/**
 * /v1beta turns the internal OpenAI stream into Gemini chunks. An error frame
 * has no `choices`, and must not be dropped on the way.
 */
import { describe, expect, it, vi } from "vitest";

const { handleChatMock } = vi.hoisted(() => ({ handleChatMock: vi.fn() }));
vi.mock("@/sse/handlers/chat.js", () => ({ handleChat: handleChatMock }));
vi.mock("@/sse/services/auth.js", () => ({
  clearAccountError: vi.fn(), getProviderCredentials: vi.fn(), isValidApiKey: vi.fn(), markAccountUnavailable: vi.fn(),
}));
vi.mock("@/sse/services/keyAccess.js", () => ({ getKeyAccessContext: vi.fn(), enforceKeyAccessResolved: vi.fn() }));
vi.mock("@/lib/localDb", () => ({ getSettings: vi.fn(async () => ({})) }));

const { POST } = await import("../../src/app/api/v1beta/models/[...path]/route.js");

// `chunks` are byte arrays or strings, delivered to the route one read at a time.
async function streamThroughRoute(...chunks) {
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
      controller.close();
    },
  });
  handleChatMock.mockResolvedValue(new Response(body, { headers: { "Content-Type": "text/event-stream" } }));
  const request = new Request("http://localhost/v1beta/models/xai/any:streamGenerateContent", {
    method: "POST",
    body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "q" }] }] }),
  });
  const response = await POST(request, { params: Promise.resolve({ path: ["xai", "any:streamGenerateContent"] }) });
  return response.text();
}

describe("/v1beta streaming errors", () => {
  it("test_error_frame_when_received_is_forwarded_as_a_gemini_error", async () => {
    const text = await streamThroughRoute(`data: ${JSON.stringify({ error: { message: "upstream exploded" } })}\n\ndata: [DONE]\n\n`);
    expect(text).toBe(`data: ${JSON.stringify({ error: { code: 502, message: "upstream exploded", status: "UNAVAILABLE" } })}\n\n`);
  });
});

describe("/v1beta lines cut between chunks", () => {
  // Multi-byte characters, so some boundaries fall inside one.
  const SSE = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "grüße €" } }] })}\n\n`
    + `data: ${JSON.stringify({ error: { message: "upstream exploded" } })}\n\n`
    + "data: [DONE]\n\n";
  const bytes = new TextEncoder().encode(SSE);

  it("test_output_when_split_at_any_byte_is_the_same_as_unsplit", async () => {
    const whole = await streamThroughRoute(bytes);
    const broken = [];
    for (let at = 1; at < bytes.length; at++) {
      if (await streamThroughRoute(bytes.slice(0, at), bytes.slice(at)) !== whole) broken.push(at);
    }
    expect(broken).toEqual([]);
  });

  it("test_last_line_when_the_stream_ends_without_a_newline_is_delivered", async () => {
    const text = await streamThroughRoute(`data: ${JSON.stringify({ error: { message: "upstream exploded" } })}`);
    expect(text).toContain("upstream exploded");
  });
});
