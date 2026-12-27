import { afterEach, expect, it, vi } from "vitest";
import { liveModelFacts } from "open-sse/providers/liveModelFacts.js";
import { resolveCopilotModels, clearCopilotModelCache } from "open-sse/services/copilotModels.js";

vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: (...args) => fetch(...args) }));

const db = vi.hoisted(() => ({
  getProviderConnections: async () => [{ provider: "github", isActive: true, id: "test",
    providerSpecificData: { enabledModels: ["gpt-5"] } }],
  getCombos: async () => [], getCustomModels: async () => [], getModelAliases: async () => ({}),
  readProviderCatalogs: vi.fn(),
}));
vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/db/repos/connectionsRepo.js", () => db);

afterEach(() => {
  vi.unstubAllGlobals();
  clearCopilotModelCache();
});

it("retains live Copilot limits and false values through refresh and explicit enablement", async () => {
  const { normalizeCatalog } = await import("../../src/lib/modelCatalog/discovery.js");
  const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");
  const capabilities = { type: "chat", supports: { vision: false, tool_calls: false,
    reasoning_effort: ["low", "high"] }, limits: { max_context_window_tokens: 64000,
    max_prompt_tokens: 60000, max_output_tokens: 4000 } };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: [
    { id: "gpt-5", capabilities, privateField: "omit" },
    { id: "disabled", capabilities, policy: { state: "disabled" } },
  ] })));
  const result = await resolveCopilotModels({ accessToken: "fixture" });
  expect(result.models).toHaveLength(1);
  expect(JSON.stringify(result.models)).not.toContain("omit");
  const models = normalizeCatalog("github", result.models);
  db.readProviderCatalogs.mockResolvedValue(new Map([["github", { models }]]));
  const rows = await buildModelsList(["llm"]);
  expect(rows.find(row => row.id.endsWith("/gpt-5"))).toMatchObject({
    context_length: 64000, max_completion_tokens: 4000, thinking_levels: ["low", "high"],
    capabilities: { vision: false, tools: false, maxInputTokens: 60000 },
  });
});

it("keeps an explicit empty list, drops malformed data and keeps missing values absent", () => {
  expect(liveModelFacts({ thinking_levels: [] })).toEqual({ thinkingLevels: [] });
  expect(liveModelFacts({ context_length: -1, supportsTools: "false", reasoning_efforts: [{}] })).toEqual({});
  expect(liveModelFacts({ supported_reasoning_levels: [{ effort: "medium" }] }))
    .toEqual({ thinkingLevels: ["medium"], reasoning: true });
});
