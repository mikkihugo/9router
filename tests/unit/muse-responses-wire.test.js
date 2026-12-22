/**
 * Muse Spark (Meta Model API) is served by the Responses API. A model that only
 * declares `supportedFormats: ["openai-responses"]` must still be reachable by an
 * OpenAI-format client: the transport must follow the translated body's wire
 * format, otherwise the Responses body (`input`) is POSTed to the default Chat
 * Completions URL and Meta rejects it with `unknown parameter `input``.
 *
 * Second half of the same bug: thinking for the Responses wire must be nested as
 * reasoning.effort, not the Chat-shaped top-level reasoning_effort (Meta rejects
 * `unknown parameter `reasoning_effort``).
 *
 * Repro model: muse/muse-spark-1.3-contributor(xhigh)
 * Ref: https://github.com/decolua/9router/pull/3757
 *
 * Third half: the registry lists only some Muse ids, and Meta answers 403
 * `client_attestation_denied` on Chat Completions for Muse Code subscription
 * keys. An id the registry does not list (muse-wonder-*, a live-catalog id, a
 * user-added id) must still ride /responses — the provider-level default
 * (`defaultTargetFormat` on the muse registry entry), not a model-id list.
 *
 * Ref: https://github.com/decolua/9router/pull/6171, #5358, #6058
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { fetchStub } = vi.hoisted(() => ({ fetchStub: vi.fn() }));

// The module, not global fetch: proxyAwareFetch keeps its own reference to the
// original, so a stubbed global would let the request reach api.meta.ai.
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

import { getModelTargetFormat, getModelSupportedFormats, getModelUpstreamId, PROVIDER_ID_TO_ALIAS } from "../../open-sse/config/providerModels.js";
import { resolveTransport } from "../../open-sse/services/provider.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");

// Mirrors the transport selection in open-sse/handlers/chatCore.js so the
// invariant (body wire === endpoint wire) can be asserted without the full
// handler harness.
function selectTransport(provider, model, sourceFormat) {
  const alias = PROVIDER_ID_TO_ALIAS[provider] || provider;
  const modelTargetFormat = getModelTargetFormat(alias, model);
  const modelSupportedFormats = getModelSupportedFormats(alias, model);
  const runtimeTransport = resolveTransport(provider, sourceFormat);
  const modelTargetTransport = modelTargetFormat ? resolveTransport(provider, modelTargetFormat) : null;
  const useTransport = (!modelSupportedFormats || modelSupportedFormats.includes(sourceFormat))
    ? runtimeTransport
    : modelTargetTransport;
  const targetFormat = useTransport?.format || modelTargetFormat || null;
  return { targetFormat, useTransport };
}

describe("Muse Responses wire routing", () => {
  it("routes Muse Ember 1.1 from Chat Completions to Meta Responses", () => {
    const { targetFormat, useTransport } = selectTransport("muse", "muse-ember-1.1", FORMATS.OPENAI);
    expect(targetFormat).toBe(FORMATS.OPENAI_RESPONSES);
    expect(useTransport?.baseUrl).toBe("https://api.meta.ai/v1/responses");
  });

  it("routes an OpenAI client to the Responses transport, matching the translated body", () => {
    const { targetFormat, useTransport } = selectTransport("muse", "muse-spark-1.3-contributor(xhigh)", FORMATS.OPENAI);
    expect(targetFormat).toBe(FORMATS.OPENAI_RESPONSES);
    expect(useTransport?.format).toBe(FORMATS.OPENAI_RESPONSES);
    expect(useTransport?.baseUrl).toBe("https://api.meta.ai/v1/responses");
  });

  it("keeps the upstream id after stripping only the thinking suffix", () => {
    expect(getModelTargetFormat("muse", "muse-spark-1.3-contributor(xhigh)")).toBe(FORMATS.OPENAI_RESPONSES);
    expect(getModelSupportedFormats("muse", "muse-spark-1.3-contributor(xhigh)")).toEqual([FORMATS.OPENAI_RESPONSES]);
    expect(getModelUpstreamId("muse", "muse-spark-1.3-contributor(xhigh)")).toBe("muse-spark-1.3-contributor(xhigh)");
  });

  it("lets a native Responses client stay on the Responses transport", () => {
    const { targetFormat, useTransport } = selectTransport("muse", "muse-spark-1.3-contributor(xhigh)", FORMATS.OPENAI_RESPONSES);
    expect(targetFormat).toBe(FORMATS.OPENAI_RESPONSES);
    expect(useTransport?.baseUrl).toBe("https://api.meta.ai/v1/responses");
  });
});

describe("Muse Responses thinking wire shape", () => {
  it("writes reasoning.effort (not top-level reasoning_effort) for the Responses wire", () => {
    const body = { input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] };
    applyThinking(FORMATS.OPENAI_RESPONSES, "muse-spark-1.3-contributor(xhigh)", body, "muse", { mode: "level", level: "xhigh" });
    expect(body.reasoning).toEqual({ effort: "xhigh", summary: "auto" });
    expect(body.reasoning_effort).toBeUndefined();
  });

  it("passes max through for muse-spark-1.3 on the Responses wire", () => {
    const body = { input: [] };
    applyThinking(FORMATS.OPENAI_RESPONSES, "muse-spark-1.3", body, "muse", { mode: "level", level: "max" });
    expect(body.reasoning).toEqual({ effort: "max", summary: "auto" });
    expect(body.reasoning_effort).toBeUndefined();
  });

  it("clamps max to xhigh for muse-spark-1.2 on the Responses wire", () => {
    const body = { input: [] };
    applyThinking(FORMATS.OPENAI_RESPONSES, "muse-spark-1.2", body, "muse", { mode: "level", level: "max" });
    expect(body.reasoning).toEqual({ effort: "xhigh", summary: "auto" });
    expect(body.reasoning_effort).toBeUndefined();
  });

  it("keeps Chat Completions clients on the Chat wire (top-level reasoning_effort)", () => {
    const body = { messages: [{ role: "user", content: "hi" }] };
    applyThinking(FORMATS.OPENAI, "muse-spark-1.3", body, "muse", { mode: "level", level: "high" });
    expect(body.reasoning_effort).toBe("high");
    expect(body.reasoning).toBeUndefined();
  });

  it("test_apply_thinking_when_chat_wire_none_for_muse_omits_reasoning_effort", () => {
    // Meta rejects reasoning_effort:"none" with HTTP 400 on Chat Completions for
    // Wonder, Spark and Ember (dev.meta.ai/docs/reasoning); omitting the field
    // runs at the model's default effort instead.
    const sparkBody = { messages: [{ role: "user", content: "hi" }], reasoning_effort: "none" };
    applyThinking(FORMATS.OPENAI, "muse-spark-1.3", sparkBody, "muse");
    expect(sparkBody.reasoning_effort).toBeUndefined();
    expect(sparkBody.reasoning).toBeUndefined();

    const wonderBody = { messages: [{ role: "user", content: "hi" }] };
    applyThinking(FORMATS.OPENAI, "muse-wonder-1.0-contributor", wonderBody, "muse", { mode: "none" });
    expect(wonderBody.reasoning_effort).toBeUndefined();

    const openAiBody = { messages: [{ role: "user", content: "hi" }] };
    applyThinking(FORMATS.OPENAI, "gpt-5.2", openAiBody, "openai", { mode: "none" });
    expect(openAiBody.reasoning_effort).toBe("none");
  });
});

// Provider-wide default: the registry lists a handful of Muse ids, but the live
// catalog (muse-wonder-*, new ids) and user-added ids are not in it. Meta answers
// 403 client_attestation_denied on Chat Completions for subscription keys, so an
// unlisted muse id must inherit the provider's Responses lane.
describe("Muse provider-wide Responses default (unlisted model ids)", () => {
  it("test_unlisted_muse_model_when_resolved_targets_responses", () => {
    expect(getModelTargetFormat("muse", "muse-wonder-1.0-contributor")).toBe(FORMATS.OPENAI_RESPONSES);
  });

  it("test_unlisted_muse_supported_formats_when_resolved_are_responses_only", () => {
    expect(getModelSupportedFormats("muse", "muse-wonder-1.0-contributor")).toEqual([FORMATS.OPENAI_RESPONSES]);
  });

  it("test_never_seen_muse_model_id_when_resolved_targets_responses", () => {
    expect(getModelTargetFormat("muse", "muse-future-9.9")).toBe(FORMATS.OPENAI_RESPONSES);
  });

  it("test_non_muse_provider_unlisted_model_when_resolved_has_no_default", () => {
    expect(getModelTargetFormat("xai", "grok-future-9.9")).toBeNull();
  });

  it("test_muse_web_chat_model_when_resolved_keeps_no_default", () => {
    expect(getModelTargetFormat("muse-web", "muse-chat")).toBeNull();
  });

  it("test_non_muse_unlisted_model_when_a_chat_client_asks_keeps_the_chat_transport", () => {
    const { useTransport } = selectTransport("xai", "grok-future-9.9", FORMATS.OPENAI);
    expect(useTransport?.baseUrl).toBe("https://api.x.ai/v1/chat/completions");
  });
});

// Handler-level: the real handleChatCore and the real default executor, only the
// HTTP call captured — the asserted URL is the URL that would go on the wire.
const MUSE_RESPONSES_URL = "https://api.meta.ai/v1/responses";

const MUSE_RESPONSES_RESPONSE_BODY = {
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
};

async function requestMuseUpstream(model) {
  fetchStub.mockReset();
  fetchStub.mockImplementation(async (url, options) => {
    if (!String(url).endsWith("/responses")) {
      return new Response(JSON.stringify({ id: "chatcmpl-1", object: "chat.completion", model: "test", choices: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (JSON.parse(options.body).stream === true) {
      const completed = { type: "response.completed", response: MUSE_RESPONSES_RESPONSE_BODY };
      const events = [
        { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [] } },
        { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "ok" },
        { type: "response.output_text.done", item_id: "msg_1", output_index: 0, content_index: 0, text: "ok" },
        completed,
      ];
      return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response(JSON.stringify(MUSE_RESPONSES_RESPONSE_BODY), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });

  const body = { model: `muse/${model}`, stream: false, max_tokens: 16, messages: [{ role: "user", content: "hi" }] };
  const result = await handleChatCore({
    body,
    modelInfo: { provider: "muse", model },
    credentials: { apiKey: "test-key", providerSpecificData: {} },
    connectionId: "muse-provider-default-test",
    sourceFormatOverride: FORMATS.OPENAI,
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
  });

  const [url, options] = fetchStub.mock.calls.at(-1);
  return { result, url, sentBody: JSON.parse(options.body) };
}

describe("Muse unlisted model routing (via the real handleChatCore and executor)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("test_unlisted_muse_model_when_a_chat_client_asks_reaches_the_responses_endpoint", async () => {
    const { url } = await requestMuseUpstream("muse-wonder-1.0-contributor");
    expect(url).toBe(MUSE_RESPONSES_URL);
  });

  it("test_unlisted_muse_request_when_translated_carries_the_responses_body_shape", async () => {
    const { sentBody } = await requestMuseUpstream("muse-wonder-1.0-contributor");
    expect(sentBody.input).toBeDefined();
  });
});
