import { expect, it } from "vitest";
import { describeChatModels } from "open-sse/providers/comboDiscovery.js";

function list(members, extra = {}) {
  const combos = new Map(Object.entries({ nested: { models: members }, target: { models: ["nested"] }, ...extra }));
  const rows = [
    { id: "target", owned_by: "combo", capabilities: { vision: true }, context_length: 999 },
    { id: "a/m", capabilities: { vision: true, reasoning: true, thinkingLevels: ["low", "high"],
      contextWindow: 8000, maxOutput: 500, thinkingRange: { min: 1, max: 100 } } },
    { id: "b/m", capabilities: { vision: false, reasoning: true, thinkingLevels: ["high", "max"],
      contextWindow: 4000, maxOutput: 1000, thinkingRange: { min: 20, max: 300 } } },
    { id: "search", kind: "webSearch", owned_by: "combo" },
  ];
  const result = describeChatModels(rows, combos, (_, row) => row?.capabilities);
  expect(rows[0].context_length).toBe(999);
  expect(result[3]).toBe(rows[3]);
  return result;
}

it("uses the intersection of live members and the smallest safe token limits", () => {
  const [combo, direct] = list(["a/m", "b/m"]);
  expect(combo).toMatchObject({
    context_length: 4000, max_completion_tokens: 500, reasoning_efforts: ["high"],
    capabilities: { vision: false, reasoning: true, thinkingRange: { min: 20, max: 100 } },
  });
  expect(direct.reasoning_efforts).toEqual(["low", "high"]);
  expect(list(["b/m", "a/m"])[0]).toEqual(combo);
});

it("does not advertise adjustable effort for pinned, unknown or cyclic members", () => {
  for (const id of ["a/m(high)", "unknown", "target"]) {
    expect(list(["b/m", id])[0].reasoning_efforts).toEqual([]);
  }
});

it("recomputes after refresh without carrying an earlier account's overrides", () => {
  const combos = new Map([["alias", { models: ["x/one", "x/two"] }]]);
  const rows = [{ id: "alias", owned_by: "combo" }];
  const a = { reasoning: true, thinkingLevels: ["low", "max"], tools: true, maxOutput: 500 };
  const b = { ...a, tools: false, thinkingLevels: [], maxOutput: 150 };
  const [before] = describeChatModels(rows, combos, () => a);
  const [after] = describeChatModels(rows, combos, id => id === "x/two" ? b : a);
  expect(before.reasoning_efforts).toEqual(["low", "max"]);
  expect(after.reasoning_efforts).toEqual([]);
  expect(after.capabilities.tools).toBe(false);
  expect(after.max_completion_tokens).toBe(150);
  expect(before.capabilities.tools).toBe(true);
});

it("drops non-overlapping budgets and does not infer a missing input limit", () => {
  const combos = new Map([["alias", { models: ["x/one", "y/two"] }]]);
  const [row] = describeChatModels([{ id: "alias", owned_by: "combo" }], combos,
    id => id === "x/one" ? { reasoning: true, thinkingRange: { min: 1, max: 10 }, maxInputTokens: 1024 }
      : { reasoning: true, thinkingRange: { min: 11, max: 40 } });
  expect(row.capabilities).not.toHaveProperty("thinkingRange");
  expect(row.capabilities).not.toHaveProperty("maxInputTokens");
});
