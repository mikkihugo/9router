import { applyThinking } from "open-sse/translator/concerns/thinkingUnified.js";
import { afterEach, expect, it } from "vitest";
import { build } from "../../src/lib/modelCatalog/sync.js";
import { getCapabilitiesForModel, setCatalogSource, setCustomCapsSource } from "open-sse/providers/capabilities.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import { modelFacts } from "open-sse/providers/modelFacts.js";

afterEach(() => {
  setCatalogSource(null);
  setCustomCapsSource(null);
});

it("keeps vendor paths distinct and preserves false, empty and missing fields", () => {
  const { facts } = build({ gateway: { models: {
    "a/m": { reasoning: true, reasoning_options: [], tool_call: false },
    "b/m": { reasoning: false, structured_output: true },
  } } }, []);
  expect(facts["gateway:a/m"]).toMatchObject({ tools: false, thinkingLevels: [] });
  expect(facts["gateway:b/m"]).toEqual({ reasoning: false, structuredOutput: true });
  expect(facts["gateway:m"]).toBeUndefined();
  expect(modelFacts({ reasoning_options: [{ type: "unknown" }] })).toEqual({});
});

it("keeps Code options separate from Moonshot and respects custom declarations", () => {
  const { facts } = build({ "kimi-code-plan-global": { models: {
    "k3.2-flash": { canonical_model_id: "moonshotai/kimi-k3.2-flash", reasoning: true,
      tool_call: false, reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }] },
  } } }, []);
  setCatalogSource({ getFacts: (p, m) => facts[p + ":" + m], getLimits: () => null, getModalities: () => null });
  expect(getThinkingLevels("kimi", "k3.2-flash")).toEqual(["low", "high", "max"]);
  expect(getCapabilitiesForModel("kimi", "k3.2-flash")).toMatchObject({
    tools: false, thinkingFormat: "kimi", canonicalModelId: "moonshotai/kimi-k3.2-flash",
  });
  setCustomCapsSource({ getDeclaredCaps: () => ({ tools: true }) });
  expect(getCapabilitiesForModel("kimi", "k3.2-flash").tools).toBe(true);
  expect(facts["moonshotai:k3.2-flash"]).toBeUndefined();
});

it("distinguishes a budget, toggle and effort", () => {
  expect(modelFacts({ reasoning_options: [{ type: "toggle" }, { type: "budget_tokens", min: 0, max: 4096 }] }))
    .toMatchObject({ thinkingCanDisable: true, thinkingRange: { min: 0, max: 4096 }, thinkingLevels: [] });
});

it("does not invent effort on fixed-reasoning models", () => {
  setCatalogSource({ getFacts: () => modelFacts({ reasoning: true, reasoning_options: [] }),
    getLimits: () => null, getModalities: () => null });
  expect(applyThinking("openai", "fixed", { reasoning_effort: "high" }, "gateway")).toEqual({});
});
