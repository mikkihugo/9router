import { describe, expect, it } from "vitest";

import {
  mapOllamaOptions,
  ollamaChatToOpenAi,
  ollamaEmbedToOpenAi,
  ollamaGenerateToOpenAi,
  openAiToOllamaChat,
  openAiToOllamaEmbed,
  openAiToOllamaEmbedding,
  openAiToOllamaGenerate,
  shapeOllamaStream,
} from "../../open-sse/services/ollamaServer.js";

const COMPLETION = {
  choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 7, completion_tokens: 3 },
};

describe("ollamaChatToOpenAi", () => {
  it("streams by default because Ollama does", () => {
    expect(ollamaChatToOpenAi({ model: "m", messages: [] }).stream).toBe(true);
  });

  it("keeps stream false when the client asks for it", () => {
    expect(ollamaChatToOpenAi({ model: "m", messages: [], stream: false }).stream).toBe(false);
  });

  it("maps options to the OpenAI names and drops an unlimited num_predict", () => {
    expect(mapOllamaOptions({ temperature: 0.2, num_predict: 50, top_k: 5 })).toEqual({ temperature: 0.2, max_tokens: 50 });
    expect(mapOllamaOptions({ num_predict: -1 })).toEqual({});
  });

  it("turns images into image_url parts", () => {
    const { messages } = ollamaChatToOpenAi({ model: "m", messages: [{ role: "user", content: "see", images: ["AAAA"] }] });

    expect(messages[0].content[1].image_url.url).toBe("data:image/png;base64,AAAA");
  });

  it("serialises tool call arguments and maps a tool result", () => {
    const { messages } = ollamaChatToOpenAi({
      model: "m",
      messages: [
        { role: "assistant", content: "", tool_calls: [{ function: { name: "f", arguments: { a: 1 } } }] },
        { role: "tool", content: "ok", tool_name: "f" },
      ],
    });

    expect(messages[0].tool_calls[0].function.arguments).toBe('{"a":1}');
    expect(messages[1]).toMatchObject({ role: "tool", tool_call_id: "f" });
  });

  it.each([
    ["json", { type: "json_object" }],
    [{ type: "object" }, { type: "json_schema", json_schema: { name: "response", schema: { type: "object" } } }],
  ])("maps format %j to response_format", (format, expected) => {
    expect(ollamaChatToOpenAi({ model: "m", messages: [], format }).response_format).toEqual(expected);
  });

  it("maps a think level to reasoning_effort", () => {
    expect(ollamaChatToOpenAi({ model: "m", messages: [], think: "max" }).reasoning_effort).toBe("high");
  });
});

describe("ollamaGenerateToOpenAi", () => {
  it("builds a system and a user message from system and prompt", () => {
    const { messages } = ollamaGenerateToOpenAi({ model: "m", system: "be brief", prompt: "hello" });

    expect(messages).toEqual([{ role: "system", content: "be brief" }, { role: "user", content: "hello" }]);
  });
});

describe("OpenAI to Ollama responses", () => {
  it("converts a chat completion with usage counts", () => {
    const chat = openAiToOllamaChat(COMPLETION, "m");

    expect(chat).toMatchObject({ model: "m", done: true, done_reason: "stop", prompt_eval_count: 7, eval_count: 3 });
    expect(chat.message).toEqual({ role: "assistant", content: "hi" });
  });

  it("parses tool call arguments back into an object", () => {
    const chat = openAiToOllamaChat({
      choices: [{ message: { tool_calls: [{ function: { name: "f", arguments: '{"a":1}' } }] }, finish_reason: "tool_calls" }],
    }, "m");

    expect(chat.message.tool_calls[0].function.arguments).toEqual({ a: 1 });
  });

  it("reports length as the done reason", () => {
    expect(openAiToOllamaChat({ choices: [{ message: {}, finish_reason: "length" }] }, "m").done_reason).toBe("length");
  });

  it("puts the generate answer in response", () => {
    const generated = openAiToOllamaGenerate(COMPLETION, "m");

    expect(generated.response).toBe("hi");
    expect(generated).not.toHaveProperty("message");
  });
});

describe("embeddings", () => {
  it("accepts the legacy prompt field and text objects", () => {
    expect(ollamaEmbedToOpenAi({ model: "m", prompt: "a" }).input).toBe("a");
    expect(ollamaEmbedToOpenAi({ model: "m", input: ["a", { text: "b" }] }).input).toEqual(["a", "b"]);
  });

  it("orders vectors by index", () => {
    const response = { data: [{ index: 1, embedding: [2] }, { index: 0, embedding: [1] }], usage: { prompt_tokens: 4 } };

    expect(openAiToOllamaEmbed(response, "m")).toEqual({ model: "m", embeddings: [[1], [2]], prompt_eval_count: 4 });
    expect(openAiToOllamaEmbedding(response)).toEqual({ embedding: [1] });
  });
});

describe("shapeOllamaStream", () => {
  async function shaped(kind) {
    const source = new Response('{"model":"m","message":{"role":"assistant","content":"a"},"done":false}\n{"model":"m","message":{"role":"assistant","content":""},"done":true}\n');
    const text = await shapeOllamaStream(source, kind).text();
    return text.trim().split("\n").map((line) => JSON.parse(line));
  }

  it("adds created_at to chat lines", async () => {
    expect((await shaped("chat"))[0].created_at).toBeTruthy();
  });

  it("renames message.content to response for generate", async () => {
    const lines = await shaped("generate");

    expect(lines[0]).toMatchObject({ response: "a", done: false });
    expect(lines[0]).not.toHaveProperty("message");
  });
});
