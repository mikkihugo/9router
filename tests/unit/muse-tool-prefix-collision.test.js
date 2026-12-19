/**
 * Collision-safe aliasing for Muse Code subscription Responses requests.
 *
 * Meta reserves a fixed set of builtin tool names (see
 * open-sse/translator/concerns/toolNamePrefix.js for the union and its sources).
 * A request may already carry a tool whose name is the would-be alias (`_bash`),
 * so the alias must move to the next free slot deterministically and the wire →
 * original map must still restore the caller's spelling on every reply path.
 */
import { describe, expect, it, vi } from "vitest";
import "../translator/registerAll.js";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {})
}));

const { FORMATS } = await import("../../open-sse/translator/formats.js");
const { translateRequest, translateResponse } = await import("../../open-sse/translator/index.js");
const { createSSETransformStreamWithLogger } = await import("../../open-sse/utils/stream.js");

const OAUTH_CREDENTIALS = { accessToken: "LLM|test-subscription-key" };
const MODEL = "muse-spark-1.3-contributor";

function chatTool(name) {
  return {
    type: "function",
    function: { name, description: `Run ${name}`, parameters: { type: "object", properties: {} } }
  };
}

function translateMuse(body) {
  return translateRequest(FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES, MODEL, body, true, OAUTH_CREDENTIALS, "muse");
}

function sseResponse(events) {
  const raw = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(raw));
      controller.close();
    }
  }), { headers: { "content-type": "text/event-stream" } });
}

async function drainStream(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  return out;
}

describe("Muse Responses tool name collision", () => {
  it("test_collision_muse_oauth_existing_underscore_alias_picks_next_deterministic_slot", () => {
    const body = {
      model: MODEL,
      messages: [{ role: "user", content: "list files" }],
      tools: [chatTool("bash"), chatTool("_bash")]
    };
    const first = translateMuse(body);
    expect(first.tools.map((tool) => tool.name)).toEqual(["_bash_2", "_bash"]);
    expect(first._toolNameMap.get("_bash_2")).toBe("bash");
    const second = translateMuse(body);
    expect(second.tools.map((tool) => tool.name)).toEqual(["_bash_2", "_bash"]);
  });

  it("test_collision_muse_oauth_alias_chain_picks_first_free_slot", () => {
    const out = translateMuse({
      model: MODEL,
      messages: [{ role: "user", content: "list files" }],
      tools: [chatTool("bash"), chatTool("_bash"), chatTool("_bash_2")]
    });
    expect(out.tools.map((tool) => tool.name)).toEqual(["_bash_3", "_bash", "_bash_2"]);
    expect(out._toolNameMap.get("_bash_3")).toBe("bash");
  });

  it("test_collision_muse_oauth_stream_delta_restores_collided_alias", async () => {
    const req = translateMuse({
      model: MODEL,
      messages: [{ role: "user", content: "list files" }],
      tools: [chatTool("bash"), chatTool("_bash")]
    });
    const sse = sseResponse([
      { type: "response.output_item.added", output_index: 0, item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "_bash_2", arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, delta: "{}" },
      { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 5, output_tokens: 3 } } }
    ]);
    const stream = createSSETransformStreamWithLogger(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI, "muse", null, req._toolNameMap);
    const readPromise = drainStream(stream.readable);
    await sse.body.pipeTo(stream.writable);
    const out = await readPromise;
    expect(out).not.toContain("_bash_2");
    expect(out).toContain('"name":"bash"');
  });

  it("test_collision_muse_oauth_replay_history_uses_same_alias", () => {
    const out = translateMuse({
      model: MODEL,
      messages: [
        { role: "user", content: "list files" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_1", content: "a.txt" }
      ],
      tools: [chatTool("bash"), chatTool("_bash")]
    });
    const call = out.input.find((item) => item.type === "function_call");
    expect(call).toMatchObject({ call_id: "call_1", name: "_bash_2" });
  });
});
