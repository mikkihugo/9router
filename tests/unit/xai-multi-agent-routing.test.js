// Curated xAI routing: every Grok model rides Chat Completions, and only
// grok-4.20-multi-agent-0309 is Responses-only (/v1/chat/completions answers
// 400 "Multi Agent requests are not allowed on chat completions", verified
// live upstream). The live catalog never overrides this: it declares no wire
// format of its own, so the registry stays the routing authority.
import { describe, expect, it } from "vitest";
import { getModelTargetFormat, getModelSupportedFormats } from "../../open-sse/config/providerModels.js";
import { resolveTransport } from "../../open-sse/services/provider.js";
import xaiProvider from "../../open-sse/providers/registry/xai.js";
import { mergeCuratedXaiModels, parseXaiModels } from "../../open-sse/services/xaiModels.js";

const CHAT_COMPLETIONS_URL = "https://api.x.ai/v1/chat/completions";
const RESPONSES_URL = "https://api.x.ai/v1/responses";
const MULTI_AGENT_MODEL = "grok-4.20-multi-agent-0309";
const REGULAR_GROK_MODELS = ["grok-4.7", "grok-4.6", "grok-4.5", "grok-4", "grok-3"];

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
