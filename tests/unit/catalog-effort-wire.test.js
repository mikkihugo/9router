import { afterEach, expect, it } from "vitest";
import { setCatalogSource } from "open-sse/providers/capabilities.js";
import { modelFacts } from "open-sse/providers/modelFacts.js";
import { applyThinking } from "open-sse/translator/concerns/thinkingUnified.js";
import { handleComboChat } from "open-sse/services/combo.js";

afterEach(() => setCatalogSource(null));

function install(options) {
  setCatalogSource({
    getLimits: () => null, getModalities: () => null,
    getFacts: () => modelFacts({ reasoning: true, reasoning_options: options }),
  });
}

it.each([
  ["openai", "gateway", { reasoning_effort: "low" }],
  ["openai-responses", "muse", { reasoning: { effort: "low", summary: "auto" } }],
  ["claude", "gateway", { thinking: { type: "enabled", budget_tokens: 2048 } }],
  ["gemini", "gateway", { generationConfig: { thinkingConfig: { thinkingBudget: 2048 } } }],
])("translates catalog control into %s without leaking foreign fields", (format, provider, expected) => {
  const budget = format === "claude" || format === "gemini";
  install(budget ? [{ type: "budget_tokens", min: 1024, max: 2048 }]
    : [{ type: "effort", values: ["low"] }]);
  const body = applyThinking(format, "fixture", budget
    ? { thinking: { type: "enabled", budget_tokens: 8192 } }
    : { reasoning_effort: "high" }, provider);
  expect(body).toMatchObject(expected);
  if (format !== "openai") expect(body).not.toHaveProperty("reasoning_effort");
  if (format !== "claude") expect(body).not.toHaveProperty("thinking");
});

it("preserves client effort across a real fallback between Chat and Responses", async () => {
  install([{ type: "effort", values: ["low", "high"] }]);
  const body = { messages: [{ role: "user", content: "test" }], reasoning_effort: "low" };
  const sent = [];
  const response = await handleComboChat({
    body, models: ["gateway/fixture", "muse/fixture"], comboStrategy: "fallback",
    comboName: "catalog-wire", log: { info() {}, warn() {} },
    handleSingleModel: async (request, seat) => {
      const [provider, model] = seat.split("/");
      sent.push(applyThinking(provider === "muse" ? "openai-responses" : "openai",
        model, structuredClone(request), provider));
      return sent.length === 1 ? Response.json({ error: { message: "rate limited" } }, { status: 429 })
        : Response.json({ choices: [] });
    },
  });
  expect(response.status).toBe(200);
  expect(sent).toHaveLength(2);
  expect(sent[0].reasoning_effort).toBe("low");
  expect(sent[1].reasoning).toMatchObject({ effort: "low" });
  expect(sent[1]).not.toHaveProperty("reasoning_effort");
  expect(body.reasoning_effort).toBe("low");
});
