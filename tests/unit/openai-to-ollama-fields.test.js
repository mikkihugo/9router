import { describe, expect, it } from "vitest";

import { openaiToOllamaRequest } from "../../open-sse/translator/request/openai-to-ollama.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";

const MESSAGES = [{ role: "user", content: "x" }];

describe("openaiToOllamaRequest structured output and sampling", () => {
  it("maps response_format json_object to format json", () => {
    expect(openaiToOllamaRequest("m", { messages: MESSAGES, response_format: { type: "json_object" } }, false).format).toBe("json");
  });

  it("maps a json_schema response_format to the schema", () => {
    const schema = { type: "object" };
    const body = { messages: MESSAGES, response_format: { type: "json_schema", json_schema: { name: "r", schema } } };

    expect(openaiToOllamaRequest("m", body, false).format).toEqual(schema);
  });

  it("moves stop, seed and the penalties into options", () => {
    const body = { messages: MESSAGES, stop: ["x"], seed: 7, frequency_penalty: 0.1, presence_penalty: 0.2 };

    expect(openaiToOllamaRequest("m", body, false).options).toEqual({ stop: ["x"], seed: 7, frequency_penalty: 0.1, presence_penalty: 0.2 });
  });
});

describe("applyThinking for the Ollama wire", () => {
  it("writes think false and no other thinking field when thinking is off", () => {
    const body = applyThinking("ollama", "gpt-oss:120b", { model: "gpt-oss:120b" }, "ollama", { mode: "none" });

    expect([body.think, body.reasoning_effort, body.enable_thinking, body.thinking]).toEqual([false, undefined, undefined, undefined]);
  });

  it("writes think false, not the model's deepseek thinking shape, for an Ollama deepseek model", () => {
    const body = applyThinking("ollama", "deepseek-v4.1-flash:cloud", { model: "deepseek-v4.1-flash:cloud" }, "ollama", { mode: "none" });

    expect([body.think, body.thinking]).toEqual([false, undefined]);
  });

  it("writes the level as think for gpt-oss", () => {
    const body = applyThinking("ollama", "gpt-oss:120b", { model: "gpt-oss:120b" }, "ollama", { mode: "level", level: "high" });

    expect(body.think).toBe("high");
  });
});
