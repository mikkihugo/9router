import { describe, expect, it } from "vitest";
import { openaiToOpenAIResponsesResponse } from "../../open-sse/translator/response/openai-responses.js";
import { createResponsesApiTransformStream } from "../../open-sse/transformer/responsesTransformer.js";

describe("Responses sequence numbering", () => {
  it("starts the first OpenAI-to-Responses event at zero", () => {
    const state = {
      responseId: "resp_test",
      seq: 0,
      nextOutputIndex: 0,
      created: 0,
      started: false,
      msgTextBuf: {},
      msgItemAdded: {},
      msgOutputIndex: {},
      msgContentAdded: {},
      msgItemDone: {},
      reasoningId: "",
      reasoningIndex: -1,
      reasoningBuf: "",
      reasoningPartAdded: false,
      reasoningDone: false,
      inThinking: false,
      funcArgsBuf: {},
      funcNames: {},
      funcCallIds: {},
      funcOutputIndex: {},
      funcArgsDone: {},
      funcItemDone: {},
      buffer: "",
      completedSent: false,
    };
    const events = [
      ...openaiToOpenAIResponsesResponse({
        id: "resp_test",
        choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "Checking" } }],
      }, state),
      ...openaiToOpenAIResponsesResponse({
        id: "resp_test",
        choices: [{ index: 0, delta: { content: "OK" } }],
      }, state),
      ...openaiToOpenAIResponsesResponse({
        id: "resp_test",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      }, state),
    ];
    expect(events[0].data.sequence_number).toBe(0);
    expect(events
      .filter(({ event }) => event === "response.output_item.added")
      .map(({ data }) => data.output_index)).toEqual([0, 1]);
    expect(events
      .filter(({ event }) => event === "response.output_item.added")
      .map(({ data }) => data.item.status)).toEqual(["in_progress", "in_progress"]);
    expect(events
      .filter(({ event }) => event === "response.output_item.done")
      .map(({ data }) => data.item.status)).toEqual(["completed", "completed"]);
  });

  it("starts the transformer stream at zero", async () => {
    const chunks = [
      { id: "resp_test", choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "Checking" } }] },
      { id: "resp_test", choices: [{ index: 0, delta: { content: "OK" } }] },
      { id: "resp_test", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ];
    const input = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(chunk) + "\n\n"));
        }
        controller.close();
      },
    });
    const output = input.pipeThrough(createResponsesApiTransformStream(null));
    const text = await new Response(output).text();
    const events = text.split("\n")
      .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
      .map((line) => JSON.parse(line.slice(6)));
    expect(events[0].sequence_number).toBe(0);
    expect(events
      .filter(({ type }) => type === "response.output_item.added")
      .map((data) => data.output_index)).toEqual([0, 1]);
    expect(events
      .filter(({ type }) => type === "response.output_item.added")
      .map((data) => data.item.status)).toEqual(["in_progress", "in_progress"]);
    expect(events
      .filter(({ type }) => type === "response.output_item.done")
      .map((data) => data.item.status)).toEqual(["completed", "completed"]);
  });
});
