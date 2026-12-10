/**
 * Chat Completions → Responses request translation: options a Chat client sends
 * must reach the Responses upstream in their Responses shapes.
 */
import { describe, expect, it } from "vitest";
import "../translator/registerAll.js";

import { translateRequest } from "../../open-sse/translator/index.js";
import { openaiToOpenAIResponsesRequest } from "../../open-sse/translator/request/openai-responses.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const MODEL = "any-model";
const SCHEMA = { type: "object", properties: { answer: { type: "string" } } };
const TOOLS = [{ type: "function", function: { name: "weather", parameters: { type: "object" } } }];
const USER = { role: "user", content: "q" };

const convert = (extra = {}, options) =>
  openaiToOpenAIResponsesRequest(MODEL, { messages: [USER], tools: TOOLS, ...extra }, true, null, options);

describe("tool options", () => {
  it.each(["auto", "required", "none"])("test_tool_choice_when_%s_is_forwarded_as_is", (choice) => {
    expect(convert({ tool_choice: choice }).tool_choice).toBe(choice);
  });

  it("test_tool_choice_when_naming_a_function_uses_the_flat_shape", () => {
    const out = convert({ tool_choice: { type: "function", function: { name: "weather" } } });
    expect(out.tool_choice).toEqual({ type: "function", name: "weather" });
  });

  it("test_tool_choice_when_already_flat_is_unchanged", () => {
    expect(convert({ tool_choice: { type: "function", name: "weather" } }).tool_choice)
      .toEqual({ type: "function", name: "weather" });
  });

  it.each([true, false])("test_parallel_tool_calls_when_%s_is_forwarded", (value) => {
    expect(convert({ parallel_tool_calls: value }).parallel_tool_calls).toBe(value);
  });

  it("test_tool_options_when_absent_add_no_fields", () => {
    expect(Object.keys(convert())).not.toEqual(expect.arrayContaining(["tool_choice"]));
  });
});

describe("response_format", () => {
  it.each(["json_object", "text"])("test_response_format_when_%s_becomes_text_format", (type) => {
    expect(convert({ response_format: { type } }).text).toEqual({ format: { type } });
  });

  it("test_response_format_when_json_schema_is_flattened_into_text_format", () => {
    const json_schema = { name: "ans", description: "d", schema: SCHEMA, strict: true };
    expect(convert({ response_format: { type: "json_schema", json_schema } }).text)
      .toEqual({ format: { type: "json_schema", ...json_schema } });
  });

  it("test_response_format_when_absent_adds_no_text_field", () => {
    expect(convert()).not.toHaveProperty("text");
  });
});

describe("system and developer messages", () => {
  const items = (messages) => openaiToOpenAIResponsesRequest(MODEL, { messages }, true, null);

  it("test_instructions_when_several_lead_the_conversation_keeps_them_all", () => {
    const out = items([{ role: "system", content: "A" }, { role: "developer", content: [{ type: "text", text: "B" }] }, USER]);
    expect(out.instructions).toBe("A\n\nB");
  });

  it.each(["system", "developer"])("test_%s_message_when_mid_conversation_stays_in_place", (role) => {
    const out = items([USER, { role: "assistant", content: "a" }, { role, content: "late" }, USER]);
    expect(out.input[2]).toEqual({ type: "message", role, content: [{ type: "input_text", text: "late" }] });
  });

  it("test_instructions_when_no_system_message_stays_empty", () => {
    expect(items([USER]).instructions).toBe("");
  });
});

describe("json_object needs the word json in input", () => {
  const JSON_FORMAT = { response_format: { type: "json_object" } };
  const convertJson = (messages, extra = JSON_FORMAT) =>
    openaiToOpenAIResponsesRequest(MODEL, { messages, ...extra }, true, null);
  const system = { role: "system", content: "Reply in JSON." };
  const HINT = { type: "message", role: "developer", content: [{ type: "input_text", text: "Respond with a JSON object." }] };
  const userItem = { type: "message", role: "user", content: [{ type: "input_text", text: "q" }] };

  it("test_instructions_when_they_alone_say_json_are_left_alone", () => {
    expect(convertJson([system, USER]).instructions).toBe("Reply in JSON.");
  });

  it("test_input_when_only_instructions_say_json_gets_one_developer_hint", () => {
    expect(convertJson([system, USER]).input).toEqual([HINT, userItem]);
  });

  it.each([
    ["an input item already says json", [system, { role: "user", content: "as json please" }], JSON_FORMAT],
    ["nothing says json", [{ role: "system", content: "Be brief." }, USER], JSON_FORMAT],
    ["the format is json_schema", [system, USER], { response_format: { type: "json_schema", json_schema: { name: "a", schema: SCHEMA } } }],
    ["there is no response_format", [system, USER], {}],
  ])("test_hint_when_%s_is_not_added", (_label, messages, extra) => {
    expect(convertJson(messages, extra).input).not.toContainEqual(HINT);
  });
});

describe("provider-declared passthrough params", () => {
  const EXTRA = { user: "u-1", search_parameters: { mode: "auto" } };

  it("test_param_when_declared_by_the_provider_is_forwarded", () => {
    const out = convert(EXTRA, { responsesPassthroughParams: ["user", "search_parameters"] });
    expect(out).toMatchObject(EXTRA);
  });

  it("test_param_when_not_declared_is_not_forwarded", () => {
    expect(convert(EXTRA)).not.toHaveProperty("user");
  });
});

describe("through translateRequest", () => {
  it("test_claude_client_when_it_forces_a_tool_sends_the_flat_tool_choice", () => {
    const body = {
      max_tokens: 10,
      messages: [USER],
      tools: [{ name: "weather", input_schema: { type: "object" } }],
      tool_choice: { type: "tool", name: "weather" },
    };
    const out = translateRequest(FORMATS.CLAUDE, FORMATS.OPENAI_RESPONSES, MODEL, body, true);
    expect(out.tool_choice).toEqual({ type: "function", name: "weather" });
  });
});
