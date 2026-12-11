import { describe, expect, it } from "vitest";
import {
  buildDroidEnterpriseConfig,
  listDroidEnterpriseCombos,
} from "../../src/app/(dashboard)/dashboard/cli-tools/components/factoryEnterpriseConfig.js";

const gatewayUrl = "https://gateway.example.test";
const models = [
  { name: "MiniMax-M3.1-Flash", provider: "anthropic" },
  { name: "grok-4.7", provider: "openai" },
  { name: "generic-chat", provider: "generic-chat-completion-api" },
];

function draft(overrides = {}) {
  return buildDroidEnterpriseConfig({
    gatewayUrl,
    selections: models,
    ...overrides,
  });
}

describe("Droid Enterprise combo selection", () => {
  it("uses only exact names of nonempty chat combos", () => {
    expect(listDroidEnterpriseCombos([
      { name: "MiniMax-M3.1-Flash", kind: null, models: ["minimax/Flash"] },
      { name: "grok-4.7", kind: "chat", models: ["gcli/grok-4.7"] },
      { name: "Search", kind: "webSearch", models: ["search/example"] },
      { name: "Fetch", kind: "webFetch", models: ["fetch/example"] },
      { name: "Empty", kind: null, models: [] },
    ])).toEqual(["MiniMax-M3.1-Flash", "grok-4.7"]);
  });
});

describe("Droid Enterprise drafts", () => {
  it("generates only selected models with their exact names and transport paths", () => {
    const result = draft({ gatewayUrl: `${gatewayUrl}/router/v1/` });
    expect(result.merged).toBe(false);
    expect(result.settings).toEqual({
      customModels: [
        {
          id: "custom:9router-minimax-m3-1-flash",
          model: "MiniMax-M3.1-Flash",
          displayName: "MiniMax-M3.1-Flash · 9Router",
          baseUrl: `${gatewayUrl}/router`,
          provider: "anthropic",
          apiKey: "${NINEROUTER_API_KEY}",
        },
        {
          id: "custom:9router-grok-4-7",
          model: "grok-4.7",
          displayName: "grok-4.7 · 9Router",
          baseUrl: `${gatewayUrl}/router/v1`,
          provider: "openai",
          apiKey: "${NINEROUTER_API_KEY}",
        },
        {
          id: "custom:9router-generic-chat",
          model: "generic-chat",
          displayName: "generic-chat · 9Router",
          baseUrl: `${gatewayUrl}/router/v1`,
          provider: "generic-chat-completion-api",
          apiKey: "${NINEROUTER_API_KEY}",
        },
      ],
    });
    const reordered = draft({ selections: [...models].reverse() });
    expect(reordered.settings.customModels.map(({ id }) => id))
      .toEqual(result.settings.customModels.map(({ id }) => id).reverse());
  });

  it("adds only new IDs, preserves existing models and policy, and is repeatable", () => {
    const current = {
      modelPolicy: { allowedModelIds: ["auto"], factoryRouterByokOnly: true },
      sessionDefaultSettings: { model: "custom:9Router-0" },
      customModels: [
        {
          id: "custom:9Router-0", model: "grok-4.7", provider: "openai",
          baseUrl: `${gatewayUrl}/v1/`, apiKeyHelper: "/example/token-helper",
          baseModelId: "grok-4.7", useInRouter: true,
        },
        {
          id: "custom:other", model: "other", provider: "anthropic",
          baseUrl: "https://other.example.test", apiKey: "${OTHER_API_KEY}",
        },
      ],
    };
    const result = draft({ selections: models.slice(0, 2), currentJson: JSON.stringify(current) });
    expect(result.merged).toBe(true);
    expect(result.addedIds).toEqual(["custom:9router-minimax-m3-1-flash"]);
    expect(result.keptIds).toEqual(["custom:9Router-0"]);
    expect(result.settings).toEqual({
      ...current,
      customModels: [...current.customModels, draft().settings.customModels[0]],
    });
    const repeated = draft({ selections: models.slice(0, 2), currentJson: JSON.stringify(result.settings) });
    expect(repeated.addedIds).toEqual([]);
    expect(repeated.settings).toEqual(result.settings);
  });

  it("never overwrites a different entry that already uses the generated ID", () => {
    const currentJson = JSON.stringify({ customModels: [{
      id: "custom:9router-grok-4-7", model: "grok-4.7", provider: "openai",
      baseUrl: "https://different.example.test/v1",
    }] });
    expect(() => draft({ currentJson })).toThrow(/already in use/i);
  });

  it("rejects a conflicting transport instead of silently preserving it", () => {
    const currentJson = JSON.stringify({ customModels: [{
      id: "custom:9Router-0", model: "grok-4.7", provider: "anthropic",
      baseUrl: gatewayUrl,
    }] });
    expect(() => draft({ currentJson })).toThrow(/different protocol/i);
    const kept = draft({ selections: [{ name: "grok-4.7" }], currentJson });
    expect(kept.addedIds).toEqual([]);
    expect(kept.keptIds).toEqual(["custom:9Router-0"]);
  });

  it("rejects an ambiguous existing match", () => {
    const currentJson = JSON.stringify({ customModels: ["a", "b"].map((id) => ({
      id: `custom:${id}`, model: "grok-4.7", provider: "openai", baseUrl: `${gatewayUrl}/v1`,
    })) });
    expect(() => draft({ currentJson })).toThrow(/multiple.*models/i);
  });

  it("rejects two combo names that generate the same ID", () => {
    expect(() => draft({ selections: [
      { name: "Grok_4.7", provider: "openai" },
      { name: "grok-4-7", provider: "openai" },
    ] })).toThrow(/same ID/i);
  });

  it.each([
    ["{", /valid JSON/i],
    ["[]", /settings object/i],
    ['{"settings":{},"revision":46}', /settings object/i],
    ['{"customModels":null}', /customModels.*array/i],
    ['{"customModels":[{"model":"x"}]}', /explicit ID/i],
    ['{"customModels":[{"id":"custom:x"},{"id":"custom:x"}]}', /duplicate ID/i],
    ['{"customModels":[{"id":"custom:x","apiKey":"fixture-literal"}]}', /literal credentials/i],
    ['{"customModels":[{"id":"custom:x","extraHeaders":{"Authorization":"fixture-literal"}}]}', /literal credentials/i],
    ['{"customModels":[{"id":"custom:x","extraHeaders":{"X-Auth-Key":"fixture-literal"}}]}', /literal credentials/i],
    ['{"customModels":[{"id":"custom:x","baseUrl":"https://user:fixture@other.example.test"}]}', /literal credentials/i],
    ['{"customModels":[{"id":"custom:x","baseUrl":"https://other.example.test?api-key=fixture"}]}', /literal credentials/i],
    ['{"customModels":[{"id":"custom:x","baseUrl":"https://other.example.test?sig=fixture"}]}', /literal credentials/i],
    ['{"customModels":[{"id":"custom:x","apiKeyHelper":"printf fixture-literal"}]}', /inline credential helper/i],
  ])("rejects unsafe input without discarding the original (%s)", (currentJson, reason) => {
    expect(() => draft({ currentJson })).toThrow(reason);
  });

  it.each([
    "http://gateway.example.test/v1",
    "https://localhost",
    "https://127.0.0.1",
    "https://foo.localhost",
    "https://[::ffff:127.0.0.1]",
    "https://user:fixture@gateway.example.test",
    "https://gateway.example.test?token=fixture",
    "https://gateway.example.test#section",
    "https://gateway.example.test/v1/responses",
    "https://gateway.example.test/v1/embeddings",
    "https://gateway.example.test/router/v1/audio/speech",
    "https://gateway.example.test/chat/completions",
  ])("rejects unsafe or incompatible gateway URLs (%s)", (url) => {
    expect(() => draft({ gatewayUrl: url })).toThrow(/gateway URL/i);
  });

  it("requires an explicit provider for a new model", () => {
    expect(() => draft({ selections: [{ name: "grok-4.7" }] })).toThrow(/protocol/i);
    expect(() => draft({ selections: [] })).toThrow(/select.*combo/i);
  });
});
