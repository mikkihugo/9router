/**
 * Muse Code subscription keys (OAuth device-code login) get 403
 * client_attestation_denied from Meta's Responses API when a function tool uses
 * one of Meta's reserved built-in names. Only those names are aliased with "_"
 * on the wire — and the caller's spelling is restored in responses — so
 * subscription keys work without impersonating the Muse client while ordinary
 * tool names keep their spelling.
 *
 * The reserved set is the v3 collision set from the wire adapter contract
 * shipped with opencode-muse-auth@0.5.0 (ADAPTER_CONTRACT.md), which supersedes
 * the earlier union of cheaper-inference/OmniRoute PR #18720 and
 * BlockedPath/pi-meta-oauth issues #37/#39/#41.
 */
import { describe, expect, it, vi } from "vitest";
import "../translator/registerAll.js";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {})
}));

const { FORMATS } = await import("../../open-sse/translator/formats.js");
const { MUSE_CODE_RESERVED_TOOL_NAMES } = await import("../../open-sse/translator/concerns/toolNamePrefix.js");
const { translateRequest, translateResponse } = await import("../../open-sse/translator/index.js");
const { createSSETransformStreamWithLogger, createPassthroughStreamWithLogger } = await import("../../open-sse/utils/stream.js");
const { handleForcedSSEToJson } = await import("../../open-sse/handlers/chatCore/sseToJsonHandler.js");

const OAUTH_CREDENTIALS = { accessToken: "LLM|test-subscription-key" };
const API_KEY_CREDENTIALS = { apiKey: "mk-test-payg-key" };
const MODEL = "muse-spark-1.3-contributor";

// Union of the OmniRoute and BlockedPath/pi-meta-oauth lists (12 unique names).
const RESERVED_TOOL_NAMES = [
  "read_file",
  "write_file",
  "edit_file",
  "bash",
  "web_search",
  "tool_search",
  "subagent_send_message",
  "subagent_cancel",
  "shell",
  "workflow",
  "get_goal",
  "search",
];

// ADAPTER_CONTRACT v3, "Builtin collision set (v3)": 40 names, each probed
// individually against api.meta.ai on 2026-10-30.
const V3_COLLISION_TOOL_NAMES = [
  "workflow", "read_file", "write_file", "edit_file", "bash", "bash_input",
  "search", "web_search", "web_fetch", "powershell", "powershell_input",
  "read_memory", "add_memory", "edit_memory", "read_skill", "write_todos",
  "monitor", "work_status", "work_list", "work_stop", "snooze_reminder",
  "apply_patch", "shell", "create_goal", "get_goal", "update_goal",
  "report_progress", "request_user_input", "cron_create", "cron_delete",
  "cron_list", "send_session_message", "list_peer_sessions",
  "subagent_send_message", "subagent_cancel", "subagent_spawn",
  "subagent_status", "subagent_wait", "subagent_read_result", "tool_search",
];

function chatTool(name) {
  return {
    type: "function",
    function: {
      name,
      description: `Run ${name}`,
      parameters: { type: "object", properties: {} }
    }
  };
}

function chatBody(overrides = {}) {
  return {
    model: MODEL,
    messages: [{ role: "user", content: "list files" }],
    tools: [chatTool("bash")],
    ...overrides
  };
}

function translateMuse(body, credentials = OAUTH_CREDENTIALS, provider = "muse", sourceFormat = FORMATS.OPENAI) {
  return translateRequest(sourceFormat, FORMATS.OPENAI_RESPONSES, MODEL, body, true, credentials, provider);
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

describe("Muse Responses tool name prefix", () => {
  it("test_request_prefix_muse_oauth_unlisted_tool_name_passes_through_unchanged", () => {
    const out = translateMuse(chatBody({ tools: [chatTool("run_command")] }));
    expect(out.tools[0].name).toBe("run_command");
    expect(out._toolNameMap).toBeUndefined();
  });

  it("test_request_prefix_muse_oauth_near_miss_tool_name_passes_through_unchanged", () => {
    const out = translateMuse(chatBody({ tools: [chatTool("read_file_content")] }));
    expect(out.tools[0].name).toBe("read_file_content");
    expect(out._toolNameMap).toBeUndefined();
  });

  it("test_request_prefix_muse_oauth_each_reserved_tool_name_is_aliased_outbound", () => {
    for (const name of RESERVED_TOOL_NAMES) {
      const out = translateMuse(chatBody({ tools: [chatTool(name)] }));
      expect(out.tools[0].name).toBe(`_${name}`);
      expect(out._toolNameMap.get(`_${name}`)).toBe(name);
    }
  });

  it("test_request_prefix_muse_oauth_v3_collision_set_is_fully_aliased_outbound", () => {
    expect(V3_COLLISION_TOOL_NAMES).toHaveLength(40);
    for (const name of V3_COLLISION_TOOL_NAMES) {
      expect(MUSE_CODE_RESERVED_TOOL_NAMES.has(name)).toBe(true);
      const out = translateMuse(chatBody({ tools: [chatTool(name)] }));
      expect(out.tools[0].name).toBe(`_${name}`);
      expect(out._toolNameMap.get(`_${name}`)).toBe(name);
    }
  });

  it("test_request_prefix_native_responses_input_prefixes_tool_without_mutating_caller_body", () => {
    const body = {
      model: MODEL,
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      tools: [{ type: "function", name: "shell", description: "Run shell", parameters: { type: "object" } }]
    };
    const out = translateMuse(body, OAUTH_CREDENTIALS, "muse", FORMATS.OPENAI_RESPONSES);
    expect(out.tools[0].name).toBe("_shell");
    expect(body.tools[0].name).toBe("shell");
  });

  it("test_replay_history_chat_assistant_tool_call_and_tool_result_keep_call_id_with_prefixed_name", () => {
    const out = translateMuse(chatBody({
      messages: [
        { role: "user", content: "list files" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: "{\"cmd\":\"ls\"}" } }] },
        { role: "tool", tool_call_id: "call_1", content: "a.txt" }
      ]
    }));
    const call = out.input.find((item) => item.type === "function_call");
    const result = out.input.find((item) => item.type === "function_call_output");
    expect(call).toMatchObject({ call_id: "call_1", name: "_bash" });
    expect(result).toMatchObject({ call_id: "call_1", output: "a.txt" });
  });

  it("test_replay_history_native_responses_function_call_prefixes_declared_name_only", () => {
    const out = translateMuse({
      model: MODEL,
      input: [
        { type: "function_call", call_id: "call_1", name: "bash", arguments: "{}" },
        { type: "function_call_output", call_id: "call_1", output: "ok" },
        { type: "function_call", call_id: "call_2", name: "undeclared_tool", arguments: "{}" }
      ],
      tools: [{ type: "function", name: "bash", parameters: { type: "object" } }]
    }, OAUTH_CREDENTIALS, "muse", FORMATS.OPENAI_RESPONSES);
    expect(out.input.map((item) => item.name)).toEqual(["_bash", undefined, "undeclared_tool"]);
  });

  it("test_forced_tool_choice_native_responses_function_choice_prefixes_name", () => {
    const out = translateMuse({
      model: MODEL,
      input: [],
      tools: [{ type: "function", name: "bash", parameters: { type: "object" } }],
      tool_choice: { type: "function", name: "bash" }
    }, OAUTH_CREDENTIALS, "muse", FORMATS.OPENAI_RESPONSES);
    expect(out.tool_choice).toEqual({ type: "function", name: "_bash" });
  });

  it("test_forced_tool_choice_chat_shaped_function_choice_prefixes_name", () => {
    const out = translateMuse({
      model: MODEL,
      input: [],
      tools: [{ type: "function", name: "bash", parameters: { type: "object" } }],
      tool_choice: { type: "function", function: { name: "bash" } }
    }, OAUTH_CREDENTIALS, "muse", FORMATS.OPENAI_RESPONSES);
    expect(out.tool_choice).toEqual({ type: "function", function: { name: "_bash" } });
  });

  it("test_duplicate_declaration_of_same_reserved_tool_name_keeps_one_alias", () => {
    const out = translateMuse(chatBody({ tools: [chatTool("bash"), chatTool("bash")] }));
    expect(out.tools.map((t) => t.name)).toEqual(["_bash", "_bash"]);
  });

  it("test_non_muse_provider_oauth_request_leaves_tool_names_unprefixed", () => {
    const out = translateMuse(chatBody(), OAUTH_CREDENTIALS, "codex");
    expect(out.tools[0].name).toBe("bash");
    expect(out._toolNameMap).toBeUndefined();
  });

  it("test_muse_api_key_connection_leaves_tool_names_unprefixed", () => {
    const out = translateMuse(chatBody(), API_KEY_CREDENTIALS);
    expect(out.tools[0].name).toBe("bash");
    expect(out._toolNameMap).toBeUndefined();
  });

  it("test_non_function_hosted_tool_leaves_declaration_untouched", () => {
    const out = translateMuse({
      model: MODEL,
      input: [],
      tools: [{ type: "web_search" }]
    }, OAUTH_CREDENTIALS, "muse", FORMATS.OPENAI_RESPONSES);
    expect(out.tools).toEqual([{ type: "web_search" }]);
  });

  it("test_stream_response_chat_client_restores_declared_tool_name", async () => {
    const req = translateMuse(chatBody());
    const toolNameMap = req._toolNameMap;
    const state = { toolNameMap };
    const events = [
      { type: "response.output_item.added", output_index: 0, item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "_bash", arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, delta: "{\"cmd\":\"ls\"}" },
      { type: "response.output_item.done", output_index: 0, item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "_bash", arguments: "{\"cmd\":\"ls\"}" } },
      { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 5, output_tokens: 3 } } }
    ];
    const translated = events.flatMap((e) => translateResponse(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI, e, state) || []);
    translated.push(translateResponse(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI, null, state));
    const names = translated.filter(Boolean)
      .flatMap((c) => c.choices?.[0]?.delta?.tool_calls || [])
      .map((tc) => tc.function?.name)
      .filter(Boolean);
    expect(names).toEqual(["bash"]);
  });

  it("test_stream_response_responses_passthrough_restores_item_and_completed_output_names", async () => {
    const req = translateMuse(chatBody(), OAUTH_CREDENTIALS, "muse", FORMATS.OPENAI_RESPONSES);
    const sse = sseResponse([
      { type: "response.output_item.added", output_index: 0, item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "_bash", arguments: "" } },
      { type: "response.completed", response: { id: "resp_1", status: "completed", output: [{ id: "fc_1", type: "function_call", call_id: "call_1", name: "_bash", arguments: "{}" }] } }
    ]);
    const stream = createPassthroughStreamWithLogger("muse", null, MODEL, null, null, null, null, req._toolNameMap);
    const readPromise = drainStream(stream.readable);
    await sse.body.pipeTo(stream.writable);
    const out = await readPromise;
    expect(out).not.toContain("_bash");
    expect(out).toContain('"name":"bash"');
  });

  it("test_nonstream_forced_sse_to_json_responses_client_restores_declared_tool_name", async () => {
    const req = translateMuse(chatBody(), OAUTH_CREDENTIALS, "muse", FORMATS.OPENAI_RESPONSES);
    const result = await handleForcedSSEToJson({
      providerResponse: sseResponse([
        { type: "response.output_item.done", output_index: 0, item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "_bash", arguments: "{}" } },
        { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 5, output_tokens: 3 } } }
      ]),
      sourceFormat: FORMATS.OPENAI_RESPONSES,
      targetFormat: FORMATS.OPENAI_RESPONSES,
      provider: "muse",
      model: MODEL,
      body: { model: MODEL, input: [] },
      stream: false,
      requestStartTime: Date.now(),
      connectionId: "test-connection",
      clientRawRequest: { endpoint: "/v1/responses" },
      toolNameMap: req._toolNameMap,
      trackDone: vi.fn(),
      appendLog: vi.fn()
    });
    const json = await result.response.json();
    expect(json.output[0].name).toBe("bash");
  });

  it("test_nonstream_forced_sse_to_json_chat_client_restores_declared_tool_name", async () => {
    const req = translateMuse(chatBody());
    const result = await handleForcedSSEToJson({
      providerResponse: sseResponse([
        { type: "response.output_item.done", output_index: 0, item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "_bash", arguments: "{}" } },
        { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 5, output_tokens: 3 } } }
      ]),
      sourceFormat: FORMATS.OPENAI,
      targetFormat: FORMATS.OPENAI_RESPONSES,
      provider: "muse",
      model: MODEL,
      body: chatBody(),
      stream: false,
      requestStartTime: Date.now(),
      connectionId: "test-connection",
      clientRawRequest: { endpoint: "/v1/chat/completions" },
      toolNameMap: req._toolNameMap,
      trackDone: vi.fn(),
      appendLog: vi.fn()
    });
    const json = await result.response.json();
    expect(json.choices[0].message.tool_calls[0].function.name).toBe("bash");
  });

  it("test_translated_stream_chat_client_restores_declared_tool_name", async () => {
    const req = translateMuse(chatBody());
    const sse = sseResponse([
      { type: "response.output_item.added", output_index: 0, item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "_bash", arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, delta: "{}" },
      { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 5, output_tokens: 3 } } }
    ]);
    const stream = createSSETransformStreamWithLogger(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI, "muse", null, req._toolNameMap);
    const readPromise = drainStream(stream.readable);
    await sse.body.pipeTo(stream.writable);
    const out = await readPromise;
    expect(out).not.toContain("_bash");
    expect(out).toContain('"name":"bash"');
  });
});
