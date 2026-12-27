import { afterEach, expect, it, vi } from "vitest";
import { translateRequest } from "open-sse/translator/index.js";
import * as capabilities from "open-sse/providers/capabilities.js";

afterEach(() => vi.restoreAllMocks());

it.each([
  ["low", ["low", "medium", "high"], "low"],
  ["none", ["low", "high"], false],
  ["high", undefined, true],
  ["high", [], true],
  ["max", ["low", "high"], true],
])("sends native think for %s with levels %j", (effort, levels, expected) => {
  vi.spyOn(capabilities, "getCapabilitiesForModel").mockReturnValue({ reasoning: true, thinkingLevels: levels });
  const result = translateRequest("openai", "ollama", "fixture", {
    messages: [{ role: "user", content: "test" }], reasoning_effort: effort,
  }, false, null, "ollama-local");
  expect(result).not.toHaveProperty("reasoning_effort");
  expect(result).not.toHaveProperty("reasoning");
  expect(result.think).toBe(expected);
});

it("leaves the Ollama default alone without a client preference", () => {
  vi.spyOn(capabilities, "getCapabilitiesForModel").mockReturnValue({ reasoning: true });
  const result = translateRequest("openai", "ollama", "fixture", {
    messages: [{ role: "user", content: "test" }],
  }, false, null, "ollama-local");
  expect(result).not.toHaveProperty("think");
});
