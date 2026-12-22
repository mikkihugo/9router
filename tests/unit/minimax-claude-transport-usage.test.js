// Regression — MiniMax on its Claude (Anthropic) transport recorded roughly
// twice the provider's prompt tokens.
//
// /v1/responses forces the openai-responses client format. No MiniMax transport
// matches it (provider.js resolveTransport finds no `openai-responses` entry
// among the openai/claude ones), so the request goes over the default Claude
// transport and the Anthropic-shaped stream is translated to the client's
// format. The claude→openai translation writes prompt_tokens = input + cache
// (the OpenAI convention) next to the raw input_tokens, and canonicalizeUsage
// folded the cache into that prompt a second time: the recorded prompt was
// 5412 for a provider that reported 2724 (2688 of them cached).
import { describe, it, expect } from "vitest";

import { createSSEStream } from "../../open-sse/utils/stream.js";
import { canonicalizeUsage } from "../../open-sse/utils/usageTracking.js";
import { calculateCostFromTokens } from "../../open-sse/providers/pricing.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const body = { model: "m", stream: true, messages: [{ role: "user", content: "hi" }] };

// MiniMax reports the TOTAL input in message_start (with the cache read) and
// the non-cached portion in message_delta.
const minimaxStream = [
  {
    type: "message_start",
    message: { id: "msg_1", model: "m", usage: { input_tokens: 2724, cache_read_input_tokens: 2688, output_tokens: 1 } },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
  { type: "content_block_stop", index: 0 },
  {
    type: "message_delta",
    delta: { stop_reason: "end_turn" },
    usage: { input_tokens: 36, output_tokens: 42, cache_read_input_tokens: 2688 },
  },
  { type: "message_stop" },
];

// The plain Anthropic shape: the input excludes the cache, message_delta
// carries the output only.
const anthropicStream = [
  {
    type: "message_start",
    message: { id: "msg_1", model: "m", usage: { input_tokens: 100, cache_read_input_tokens: 4000, output_tokens: 1 } },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 42 } },
  { type: "message_stop" },
];

const toSse = (chunks) =>
  chunks.map((chunk) => `event: ${chunk.type}\ndata: ${JSON.stringify(chunk)}\n\n`).join("");

async function record(chunks) {
  let completed = null;
  const stream = createSSEStream({
    mode: "translate",
    targetFormat: FORMATS.CLAUDE,
    sourceFormat: FORMATS.OPENAI_RESPONSES,
    provider: "minimax",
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

  await writer.write(new TextEncoder().encode(toSse(chunks)));
  await writer.close();
  await readPromise;

  // What saveUsageStats persists: canonicalizeUsage() of the stream's usage.
  return canonicalizeUsage(completed);
}

describe("claude transport usage accounting", () => {
  it("records MiniMax's prompt once, not the cache on top of it", async () => {
    const recorded = await record(minimaxStream);

    expect(recorded.prompt_tokens).toBe(2724);
    expect(recorded.cached_tokens).toBe(2688);
    expect(recorded.completion_tokens).toBe(42);
  });

  it("records the Anthropic prompt (input + cache read) once", async () => {
    const recorded = await record(anthropicStream);

    expect(recorded.prompt_tokens).toBe(4100);
    expect(recorded.cached_tokens).toBe(4000);
    expect(recorded.completion_tokens).toBe(42);
  });

  it("does not charge the cached tokens at the full input rate", async () => {
    const recorded = await record(minimaxStream);
    const pricing = { input: 3, output: 15, cached: 0.3 };

    // 36 uncached input tokens + 2688 cached — not 2724 uncached + 2688 cached.
    expect(calculateCostFromTokens(recorded, pricing)).toBeCloseTo((36 * 3 + 2688 * 0.3 + 42 * 15) / 1_000_000, 12);
  });
});
