// Regression (translate path) — the OpenAI→Claude translation kept the estimate
// a finish chunk injected instead of the provider's real usage.
//
// The Claude response translator folds a usage frame that carries a choice into
// its own Claude-shaped usage. A usage-only frame has no choice to fold into
// (the OpenAI spec's `stream_options.include_usage` chunk is exactly
// `"choices": []`), so the estimate the finish chunk injected stayed in
// state.usage and the provider's real counts were max-merged into it: the log
// carried the guessed input token count and the `estimated` flag next to the
// real numbers.
import { describe, it, expect } from "vitest";

import { createSSEStream } from "../../open-sse/utils/stream.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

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

// The usage-only frame: real counts, no choice to translate.
const usageOnlyChunk = {
  id: "chatcmpl-agnes-0001",
  object: "chat.completion.chunk",
  created: 1700000000,
  model: "m",
  choices: [],
  usage: {
    prompt_tokens: 5174,
    completion_tokens: 2,
    prompt_tokens_details: { cached_tokens: 6016 },
  },
};

// A prompt big enough that 9router's own estimate (json length / 4 = 7843, plus
// the 2000-token context buffer) overshoots the provider's real prompt_tokens
// (5174) — the pre-fix merge kept the estimate.
const body = {
  model: "m",
  stream: true,
  messages: [{ role: "user", content: "x".repeat(31300) }],
};

async function run(chunks) {
  let completed = null;
  const stream = createSSEStream({
    mode: "translate",
    targetFormat: FORMATS.OPENAI,
    sourceFormat: FORMATS.CLAUDE,
    provider: "agnes",
    body,
    onStreamComplete: (_content, usage) => { completed = usage; },
  });

  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const readPromise = (async () => {
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }
  })();

  const sse = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
  await writer.write(new TextEncoder().encode(sse));
  await writer.close();
  await readPromise;
  return completed;
}

describe("openai→claude translate path usage", () => {
  it("logs the provider's real usage, not the finish-chunk estimate", async () => {
    const usage = await run([contentChunk, finishChunk, usageOnlyChunk]);

    expect(usage).toBeTruthy();
    expect(usage.prompt_tokens).toBe(5174);
    expect(usage.cached_tokens).toBe(6016);
    expect(usage.completion_tokens).toBe(2);
    // The estimate must not survive next to the provider's real counts.
    expect(usage.estimated).toBeFalsy();
    expect(usage.input_tokens).toBeUndefined();
  });
});
