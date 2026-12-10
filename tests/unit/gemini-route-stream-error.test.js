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

async function streamThroughRoute(upstreamSse) {
  handleChatMock.mockResolvedValue(new Response(upstreamSse, { headers: { "Content-Type": "text/event-stream" } }));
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
