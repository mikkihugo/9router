// Regression — the kiro→claude route recorded the prompt twice over.
//
// KiroExecutor reports the metricsEvent totals in the OpenAI convention:
// prompt_tokens is the WHOLE input (cache read and cache write included) and
// the cache rides alongside in cache_read_input_tokens. The kiro→claude
// translator copied that cache-inclusive prompt straight into the Claude field
// input_tokens, which the Claude convention defines as the input WITHOUT the
// cache. canonicalizeUsage folds the cache into a Claude-shaped usage, so the
// cache was counted a second time: a turn whose true input was 103000 was
// recorded as 103000 + 98000 + 1912 = 220912, and the cached tokens were
// billed at the full input rate on top of the cache rate.
//
// The recorded prompt must be the provider's true total, counted once, with
// the cache read and the cache write kept as the subsets they are.
import { describe, it, expect } from "vitest";

import { createSSEStream } from "../../open-sse/utils/stream.js";
import { canonicalizeUsage } from "../../open-sse/utils/usageTracking.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const body = { model: "kr/claude-sonnet-4.5", stream: true, messages: [{ role: "user", content: "hi" }] };

// The chunk KiroExecutor emits: OpenAI-shaped, with the usage on the finish
// chunk. prompt_tokens is the cache-inclusive total, the cache rides in the
// flat Chat spelling the executor uses.
const kiroChunk = (usage) => ({
  id: "chatcmpl-kiro",
  object: "chat.completion.chunk",
  created: 1,
  model: "kr/claude-sonnet-4.5",
  choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  usage,
});

const toSse = (chunks) => chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");

// Runs the real kiro→claude translate path and returns what saveUsageStats
// persists: canonicalizeUsage() of the stream's usage.
async function record(chunks) {
  let completed = null;
  const stream = createSSEStream({
    mode: "translate",
    targetFormat: FORMATS.KIRO,
    sourceFormat: FORMATS.CLAUDE,
    provider: "kiro",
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

  return canonicalizeUsage(completed);
}

describe("kiro -> claude usage accounting", () => {
  it("records the cache-inclusive prompt once, not the cache on top of it", async () => {
    const recorded = await record([
      kiroChunk({
        prompt_tokens: 103000,
        completion_tokens: 640,
        total_tokens: 103640,
        cache_read_input_tokens: 98000,
        cache_creation_input_tokens: 1912,
      }),
    ]);

    // The provider's true input was 103000 — the cache read and the cache
    // write are subsets of it, not extra tokens.
    expect(recorded.prompt_tokens).toBe(103000);
    expect(recorded.cached_tokens).toBe(98000);
    expect(recorded.cache_creation_input_tokens).toBe(1912);
    expect(recorded.completion_tokens).toBe(640);
    expect(recorded.total_tokens).toBe(103640);
  });

  it("records a cache-free turn unchanged", async () => {
    const recorded = await record([
      kiroChunk({ prompt_tokens: 500, completion_tokens: 20, total_tokens: 520 }),
    ]);

    expect(recorded.prompt_tokens).toBe(500);
    expect(recorded.cached_tokens).toBe(0);
    expect(recorded.completion_tokens).toBe(20);
  });
});
