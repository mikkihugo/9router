// Curated xAI routing: every Grok model rides Chat Completions, and only the
// multi-agent family is Responses-only (/v1/chat/completions answers 400
// "Multi Agent requests are not allowed on chat completions", verified
// live upstream). The live catalog never overrides this: it declares no wire
// format of its own, so the registry stays the routing authority.
//
// The handler-level block drives the real handleChatCore and the real executor:
// only the HTTP call is captured, so the asserted URL is the URL that would go
// on the wire and the asserted body is the wire format that would be sent.
import { beforeEach, describe, expect, it, vi } from "vitest";

const { fetchStub } = vi.hoisted(() => ({ fetchStub: vi.fn() }));

// The module, not global fetch: proxyAwareFetch keeps its own reference to the
// original, so a stubbed global would let the request reach api.x.ai.
vi.mock("../../open-sse/utils/proxyFetch.js", async (importOriginal) => ({
  ...(await importOriginal()),
  proxyAwareFetch: fetchStub,
}));

vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(),
    logRawRequest: vi.fn(),
    logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(),
    logConvertedResponse: vi.fn(),
    logError: vi.fn(),
  }),
}));

vi.mock("../../open-sse/utils/stream.js", () => ({
  COLORS: { red: "", reset: "" },
  createPassthroughStreamWithLogger: vi.fn(() => new TransformStream()),
}));

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

// image.js imports Agent from "undici" (not installed in some dev envs); the
// prefetch path is irrelevant to routing assertions.
vi.mock("../../open-sse/translator/concerns/image.js", () => ({
  encodeDataUri: (mimeType, base64) => `data:${mimeType};base64,${base64}`,
  parseDataUri: () => ({ mimeType: "image/png", base64: "" }),
  fetchImageAsBase64: async () => null,
}));

import { getModelTargetFormat, getModelSupportedFormats } from "../../open-sse/config/providerModels.js";
import { resolveTransport } from "../../open-sse/services/provider.js";
import xaiProvider from "../../open-sse/providers/registry/xai.js";
import { mergeCuratedXaiModels, parseXaiModels } from "../../open-sse/services/xaiModels.js";

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");

const CHAT_COMPLETIONS_URL = "https://api.x.ai/v1/chat/completions";
const RESPONSES_URL = "https://api.x.ai/v1/responses";
const MULTI_AGENT_MODEL = "grok-4.20-multi-agent-0309";
// Every spelling xAI advertises for the multi-agent model: the canonical dated
// id, the bare family id and its -latest alias.
const MULTI_AGENT_SPELLINGS = [
  "grok-4.20-multi-agent-0309",
  "grok-4.20-multi-agent",
  "grok-4.20-multi-agent-latest",
];
const REGULAR_GROK_MODELS = ["grok-4.7", "grok-4.6", "grok-4.5", "grok-4", "grok-3"];

const RESPONSES_RESPONSE_BODY = {
  id: "resp_1",
  object: "response",
  created_at: 0,
  status: "completed",
  model: "test",
  output: [{
    type: "message",
    id: "msg_1",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "ok", annotations: [] }],
  }],
  usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
};

const RESPONSES_TOOL_RESPONSE_BODY = {
  id: "resp_2",
  object: "response",
  created_at: 0,
  status: "completed",
  model: "test",
  output: [{
    type: "function_call",
    id: "fc_1",
    call_id: "call_1",
    name: "shell",
    arguments: "{\"cmd\":\"ls\"}",
  }],
};

const CHAT_RESPONSE_BODY = {
  id: "chatcmpl-1",
  object: "chat.completion",
  model: "test",
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};

// Drive one chat request through the real handler and the real executor and
// report the URL and the body that went on the wire.
async function requestUpstream(model, sourceFormat = "openai", overrides = {}) {
  const { upstreamJson = false, responseBody = RESPONSES_RESPONSE_BODY } = overrides;
  fetchStub.mockReset();
  // The translator pins stream:true on the Responses wire, and xAI then
  // answers with SSE; a non-streaming body answers JSON.
  fetchStub.mockImplementation(async (url, options) => {
    if (!String(url).endsWith("/responses")) {
      return new Response(JSON.stringify(CHAT_RESPONSE_BODY), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (!upstreamJson && JSON.parse(options.body).stream === true) {
      const completed = { type: "response.completed", response: RESPONSES_RESPONSE_BODY };
      const events = [
        { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } },
        { type: "response.content_part.added", item_id: "msg_1", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
        { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "ok" },
        { type: "response.output_text.done", item_id: "msg_1", output_index: 0, content_index: 0, text: "ok" },
        completed,
      ];
      return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response(JSON.stringify(responseBody), { status: 200, headers: { "content-type": "application/json" } });
  });

  const body = sourceFormat === "openai-responses"
    ? {
      model: `xai/${model}`,
      stream: false,
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
    }
    : sourceFormat === "claude"
      ? {
        model: `xai/${model}`,
        stream: false,
        max_tokens: 16,
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }
      : { model: `xai/${model}`, stream: false, max_tokens: 16, messages: [{ role: "user", content: "hi" }] };

  const result = await handleChatCore({
    body,
    modelInfo: { provider: "xai", model },
    credentials: { apiKey: "test-key", providerSpecificData: {} },
    connectionId: "xai-multi-agent-test",
    sourceFormatOverride: sourceFormat,
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
  });

  const [url, options] = fetchStub.mock.calls.at(-1);
  return { result, url, sentBody: JSON.parse(options.body) };
}

describe("xAI curated routing", () => {
  it("test_multi_agent_model_when_requested_is_responses_only", () => {
    expect(getModelTargetFormat("xai", MULTI_AGENT_MODEL)).toBe("openai-responses");
    expect(getModelSupportedFormats("xai", MULTI_AGENT_MODEL)).toEqual(["openai-responses"]);
  });

  it("test_regular_grok_model_when_requested_keeps_the_chat_completions_lane", () => {
    for (const model of REGULAR_GROK_MODELS) {
      expect(getModelTargetFormat("xai", model)).toBeNull();
      expect(getModelSupportedFormats("xai", model)).toBeNull();
    }
  });

  it("test_transport_when_the_client_speaks_chat_completions_uses_chat_completions", () => {
    expect(resolveTransport("xai", "openai").baseUrl).toBe(CHAT_COMPLETIONS_URL);
  });

  it("test_transport_when_the_client_speaks_responses_uses_responses", () => {
    expect(resolveTransport("xai", "openai-responses").baseUrl).toBe(RESPONSES_URL);
  });

  it("test_live_entry_when_merged_declares_no_wire_format_of_its_own", () => {
    const live = parseXaiModels({ data: [{ id: MULTI_AGENT_MODEL, context_length: 1000000 }] });
    const merged = mergeCuratedXaiModels(live, xaiProvider.models);
    expect(merged.find((model) => model.id === MULTI_AGENT_MODEL).targetFormat).toBeUndefined();
  });

  it("test_registry_when_inspected_declares_one_responses_only_model", () => {
    expect(xaiProvider.transports.map((transport) => transport.format)).toEqual([
      "openai", "openai-responses",
    ]);
    const responsesOnly = xaiProvider.models.filter((model) =>
      model.supportedFormats?.includes("openai-responses"));
    expect(responsesOnly.map((model) => model.id)).toEqual([MULTI_AGENT_MODEL]);
  });
});

describe("xAI multi-agent family rule (registry)", () => {
  it.each(MULTI_AGENT_SPELLINGS)(
    "test_multi_agent_spelling_when_resolved_is_responses_only",
    (model) => {
      expect(getModelTargetFormat("xai", model)).toBe("openai-responses");
      expect(getModelSupportedFormats("xai", model)).toEqual(["openai-responses"]);
    },
  );

  it.each(["grok-4.20-reasoning", "grok-4.7", "grok-imagine-video"])(
    "test_non_multi_agent_model_when_resolved_stays_unpinned",
    (model) => {
      expect(getModelTargetFormat("xai", model)).toBeNull();
      expect(getModelSupportedFormats("xai", model)).toBeNull();
    },
  );
});

describe("xAI multi-agent routing (via the real handleChatCore and executor)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(MULTI_AGENT_SPELLINGS)(
    "test_multi_agent_spelling_when_a_chat_client_asks_for_it_reaches_the_responses_endpoint",
    async (model) => {
      const { result, url, sentBody } = await requestUpstream(model);
      expect(result.success).toBe(true);
      expect(url).toBe(RESPONSES_URL);
      expect(sentBody.input).toBeDefined();
      expect(sentBody.messages).toBeUndefined();
    },
  );

  it("test_multi_agent_model_when_a_chat_client_asks_for_it_gets_a_chat_completion_back", async () => {
    const { result } = await requestUpstream("grok-4.20-multi-agent");
    const completion = await result.response.json();
    expect(completion.object).toBe("chat.completion");
    expect(completion.choices[0].message.role).toBe("assistant");
    expect(completion.output).toBeUndefined();
  });

  it("test_regular_grok_model_when_a_chat_client_asks_for_it_stays_on_chat_completions", async () => {
    const { result, url, sentBody } = await requestUpstream("grok-4.7");
    expect(result.success).toBe(true);
    expect(url).toBe(CHAT_COMPLETIONS_URL);
    expect(sentBody.messages).toBeDefined();
    expect(sentBody.input).toBeUndefined();
  });

  it("test_multi_agent_model_when_a_responses_client_asks_for_it_reaches_the_responses_endpoint", async () => {
    const { result, url } = await requestUpstream("grok-4.20-multi-agent", "openai-responses");
    expect(result.success).toBe(true);
    expect(url).toBe(RESPONSES_URL);
  });
});

// The Responses wire pins stream:true, but an upstream may still answer
// HTTP 200 application/json with a Responses body. The non-streaming path
// must hand the client its own format, not the raw Responses body.
describe("xAI multi-agent with a JSON (non-SSE) Responses answer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("test_chat_client_when_the_upstream_answers_json_gets_a_chat_completion", async () => {
    const { result, sentBody } = await requestUpstream("grok-4.20-multi-agent", "openai", { upstreamJson: true });
    expect(sentBody.stream).toBe(true);
    expect(result.success).toBe(true);
    const body = await result.response.json();
    expect(body.object).toBe("chat.completion");
    expect(body.choices[0].message.role).toBe("assistant");
    expect(body.choices[0].message.content).toBe("ok");
    expect(body.output).toBeUndefined();
  });

  it("test_chat_client_when_the_upstream_answers_json_gets_the_usage", async () => {
    const { result } = await requestUpstream("grok-4.20-multi-agent", "openai", { upstreamJson: true });
    expect(result.success).toBe(true);
    const body = await result.response.json();
    // The Responses usage (input_tokens/output_tokens) is pivoted to the Chat
    // Completions usage names; the non-streaming path then adds its buffer.
    expect(body.usage.completion_tokens).toBe(1);
    expect(body.usage.prompt_tokens).toBe(3 + 2000);
  });

  it("test_chat_client_when_the_upstream_answers_json_with_a_function_call_gets_tool_calls", async () => {
    const { result } = await requestUpstream("grok-4.20-multi-agent", "openai", {
      upstreamJson: true,
      responseBody: RESPONSES_TOOL_RESPONSE_BODY,
    });
    expect(result.success).toBe(true);
    const body = await result.response.json();
    expect(body.object).toBe("chat.completion");
    expect(body.choices[0].message.tool_calls[0].function.name).toBe("shell");
    expect(body.choices[0].message.tool_calls[0].function.arguments).toBe("{\"cmd\":\"ls\"}");
    expect(body.output).toBeUndefined();
  });

  it("test_claude_client_when_the_upstream_answers_json_gets_a_messages_body", async () => {
    const { result } = await requestUpstream("grok-4.20-multi-agent", "claude", { upstreamJson: true });
    expect(result.success).toBe(true);
    const body = await result.response.json();
    expect(body.type).toBe("message");
    expect(body.content[0].type).toBe("text");
    expect(body.content[0].text).toBe("ok");
    expect(body.output).toBeUndefined();
  });

  it("test_responses_client_when_the_upstream_answers_json_still_gets_the_responses_body", async () => {
    const { result } = await requestUpstream("grok-4.20-multi-agent", "openai-responses", { upstreamJson: true });
    expect(result.success).toBe(true);
    const body = await result.response.json();
    expect(body.object).toBe("response");
    expect(body.output[0].content[0].text).toBe("ok");
  });
});
