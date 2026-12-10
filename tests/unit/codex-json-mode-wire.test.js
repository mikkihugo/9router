/** What the Codex backend receives for a Chat request in JSON mode. */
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

const SYSTEM = "Answer in JSON.";
const PLAIN_MODEL = "gpt-6.2-astra";
const LITE_MODEL = "gpt-6.2-sol";

async function codexWireBody(model) {
  fetchMock.mockImplementation(async () => new Response('{"error":{"message":"stop here"}}', { status: 400 }));
  await handleChatCore({
    body: { stream: false, response_format: { type: "json_object" }, messages: [{ role: "system", content: SYSTEM }, { role: "user", content: "q" }] },
    modelInfo: { provider: "codex", model },
    credentials: { accessToken: "test-token", providerSpecificData: {} },
    connectionId: "test-connection",
  });
  return JSON.parse(fetchMock.mock.calls[0][1].body);
}

const texts = (body) => body.input.filter((item) => item.type === "message").map((item) => [item.role, item.content[0].text]);

beforeEach(() => { fetchMock.mockReset(); });

describe("Codex JSON mode", () => {
  it("test_instructions_when_the_system_prompt_alone_says_json_are_the_clients", async () => {
    expect((await codexWireBody(PLAIN_MODEL)).instructions).toBe(SYSTEM);
  });

  it("test_input_when_the_system_prompt_alone_says_json_gains_one_developer_hint", async () => {
    expect(texts(await codexWireBody(PLAIN_MODEL))).toEqual([["developer", "Respond with a JSON object."], ["user", "q"]]);
  });

  it("test_lite_model_when_given_json_mode_carries_the_clients_instructions", async () => {
    const body = await codexWireBody(LITE_MODEL);
    expect(texts(body)).toEqual([["developer", SYSTEM], ["developer", "Respond with a JSON object."], ["user", "q"]]);
  });
});
