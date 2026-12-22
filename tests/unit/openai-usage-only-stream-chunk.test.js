// Regression — an OpenAI-compatible provider that reports its real token counts
// in a trailing usage-only chunk (Agnes, apihub.agnes-ai.com) had that chunk
// dropped by the passthrough loop: hasValuableContent() saw an empty delta with
// no finish_reason and skipped the chunk, so the estimate injected on the
// earlier finish chunk was all 9router ever logged (prompt_tokens 9843,
// cached_tokens 0, estimated:true) instead of Agnes' real 5174 / 6016.
import { describe, it, expect } from "vitest";

import { createSSEStream } from "../../open-sse/utils/stream.js";

const contentChunk = {
  id: "chatcmpl-agnes-0001",
  object: "chat.completion.chunk",
  created: 1700000000,
  model: "m",
  choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }],
};

const finishChunk = {
  id: "chatcmpl-agnes-0001",
  object: "chat.completion.chunk",
  created: 1700000000,
  model: "m",
  choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
};

// Agnes' real shape: usage-only chunk, empty delta, no finish_reason.
const usageOnlyChunk = {
  id: "chatcmpl-agnes-0001",
  object: "chat.completion.chunk",
  created: 1700000000,
  model: "m",
  choices: [{ index: 0, delta: {} }],
  usage: {
    prompt_tokens: 5174,
    completion_tokens: 2,
    prompt_tokens_details: { cached_tokens: 6016 },
  },
};

// A prompt big enough that 9router's own estimate (json length / 4 = 7843, plus
// the 2000-token context buffer) overshoots Agnes' real prompt_tokens (5174) —
// the pre-fix merge kept the estimate and logged 9843 instead of 5174.
const body = {
  model: "m",
  stream: true,
  messages: [{ role: "user", content: "x".repeat(31300) }],
};

const sse = [
  contentChunk,
  finishChunk,
  usageOnlyChunk,
].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";

async function run(sseBody) {
  let completed = null;
  const stream = createSSEStream({
    mode: "passthrough",
    provider: "agnes",
    body,
    onStreamComplete: (_content, usage) => { completed = usage; },
  });

  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const decoder = new TextDecoder();
  const readPromise = (async () => {
    let out = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
    }
    return out;
  })();

  await writer.write(new TextEncoder().encode(sseBody));
  await writer.close();
  return { out: await readPromise, usage: completed };
}

describe("openai passthrough usage-only chunk", () => {
  it("logs the provider's real usage instead of the finish-chunk estimate", async () => {
    const { usage } = await run(sse);

    expect(usage).toBeTruthy();
    expect(usage.prompt_tokens).toBe(5174);
    expect(usage.cached_tokens).toBe(6016);
    expect(usage.estimated).toBeFalsy();
  });

  it("forwards the usage-only chunk to the client", async () => {
    const { out } = await run(sse);

    const forwarded = out
      .split("\n")
      .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
      .map((line) => JSON.parse(line.slice(6)));

    const real = forwarded.find((chunk) => chunk.usage?.prompt_tokens === 5174);
    expect(real).toBeDefined();
    expect(real.usage.prompt_tokens_details.cached_tokens).toBe(6016);
  });
});
