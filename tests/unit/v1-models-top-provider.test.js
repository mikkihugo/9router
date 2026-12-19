import { describe, expect, it, vi } from "vitest";
import { setCatalogSource } from "../../open-sse/providers/capabilities.js";

const db = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getCombos: vi.fn(),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
}));

vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/disabledModelsDb", () => ({
  getDisabledModels: vi.fn(async () => ({})),
}));

const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");

// models.dev lists opencode-go/longcat-2.5 at 1000000/262144. The gateway
// published 200000/64000 because the synced catalog carried no opencode-go
// limits, and OpenRouter-format clients could not see the output limit at all:
// /v1/models emitted context_length / max_completion_tokens but not the nested
// `top_provider` block their discovery schema reads.
const syncedLimits = { contextWindow: 1000000, maxOutput: 262144 };

async function publish({ connections, combos }) {
  db.getProviderConnections.mockResolvedValue(connections);
  db.getCombos.mockResolvedValue(combos);
  setCatalogSource({
    getModalities: () => null,
    getLimits: (provider, model) =>
      provider === "opencode-go" && model === "longcat-2.5" ? syncedLimits : null,
  });
  try {
    return await buildModelsList(["llm"]);
  } finally {
    setCatalogSource(null);
  }
}

describe("/v1/models token limit publication", () => {
  it("publishes_top_provider_with_the_output_limit_for_a_provider_model", async () => {
    const models = await publish({
      connections: [{
        id: 1,
        provider: "opencode-go",
        isActive: true,
        providerSpecificData: { enabledModels: ["longcat-2.5"] },
      }],
      combos: [],
    });
    const entry = models.find((model) => model.id === "ocg/longcat-2.5");

    // Was 200000/64000 from the default floor before the sync covered the id,
    // and OpenRouter-format clients saw no output limit at all.
    expect(entry).toMatchObject({
      context_length: 1000000,
      max_completion_tokens: 262144,
      top_provider: { context_length: 1000000, max_completion_tokens: 262144 },
    });
  });

  it("publishes_top_provider_context_length_matching_the_snake_case_field", async () => {
    // The nested block must not be able to disagree with the top-level fields.
    const models = await publish({
      connections: [{
        id: 1,
        provider: "opencode-go",
        isActive: true,
        providerSpecificData: { enabledModels: ["longcat-2.5"] },
      }],
      combos: [],
    });
    const entry = models.find((model) => model.id === "ocg/longcat-2.5");

    expect(entry.top_provider.context_length).toBe(entry.context_length);
  });

  it("publishes_top_provider_max_completion_tokens_matching_the_snake_case_field", async () => {
    const models = await publish({
      connections: [{
        id: 1,
        provider: "opencode-go",
        isActive: true,
        providerSpecificData: { enabledModels: ["longcat-2.5"] },
      }],
      combos: [],
    });
    const entry = models.find((model) => model.id === "ocg/longcat-2.5");

    expect(entry.top_provider.max_completion_tokens).toBe(entry.max_completion_tokens);
  });

  it("publishes_top_provider_for_a_combo_with_the_fixed_member_limit", async () => {
    // A combo seat can serve the request, so its published window is the
    // smallest seat — which dragged the whole combo down while the member
    // resolved to the 200k floor.
    const models = await publish({
      connections: [{
        id: 1,
        provider: "opencode-go",
        isActive: true,
        providerSpecificData: { enabledModels: ["longcat-2.5"] },
      }],
      combos: [{ name: "longcat-combo", models: ["ocg/longcat-2.5"] }],
    });
    const combo = models.find((model) => model.id === "longcat-combo");

    expect(combo).toMatchObject({
      context_length: 1000000,
      max_completion_tokens: 262144,
      top_provider: { context_length: 1000000, max_completion_tokens: 262144 },
      capabilities: { contextWindow: 1000000, maxOutput: 262144 },
    });
  });
});
