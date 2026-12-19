import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// `ocg/longcat-2.5` published 200000/64000 while models.dev lists
// opencode-go/longcat-2.5 at 1000000/262144, and the synced catalog carried no
// opencode-go limits at all. The limit half of the catalog was only built for
// models the static registry enumerates, and the registry is a curated subset:
// opencode-go declares 45 of models.dev's 51, so longcat-2.5 had no entry and
// the hand-written tables fell through to the 200000/64000 floor. The fix
// collects limits for every model the gateway lists upstream.

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9r-catalog-"));
process.env.DATA_DIR = dataDir;
const catalogFile = path.join(dataDir, "model-catalog.json");

// The upstream record opencode-go actually serves, including the ids its
// registry entry does not list.
const upstream = {
  "opencode-go": {
    models: {
      "longcat-2.5": { modalities: { input: ["text", "image"] }, limit: { context: 1000000, output: 262144 } },
      "longcat-2.6-flash-preview": { limit: { context: 1048576, output: 262144 } },
      // agrees with the registry snapshot's own resolution: no delta either way
      "qwen3.8-flash": { limit: { context: 1000000, output: 131072 } },
    },
  },
};
// The registry snapshot: the models opencode-go.js declares. `current` is what
// the hand-written tables resolve on their own.
const entries = [
  { provider: "opencode-go", model: "qwen3.8-flash", current: { contextWindow: 1000000, maxOutput: 131072 } },
];

let build, getCatalogLimits, getCatalogModalities, invalidateCatalog, capabilities;

// Resolved before the reader is installed: build() detaches it itself now, but
// a result captured up front is the one the assertions below talk about.
let built;

beforeAll(async () => {
  ({ build } = await import("../../src/lib/modelCatalog/sync.js"));
  ({ getCatalogLimits, getCatalogModalities, invalidateCatalog } = await import("../../open-sse/providers/catalogOverride.js"));
  capabilities = await import("../../open-sse/providers/capabilities.js");
  built = build(upstream, entries);
  fs.writeFileSync(catalogFile, JSON.stringify({ v: 3, models: built.models, providers: built.providers }), "utf8");
  invalidateCatalog();
  capabilities.setCatalogSource({
    getModalities: getCatalogModalities,
    getLimits: getCatalogLimits,
  });
});

afterAll(() => {
  capabilities.setCatalogSource(null);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("model catalog limit coverage for a registered gateway", () => {
  it("builds_the_upstream_limit_for_a_model_the_registry_does_not_list", () => {
    // longcat-2.5 is served by opencode-go and absent from its registry entry,
    // so nothing covered it and the generic 200000 floor stood.
    expect(built.providers["opencode-go"]["longcat-2.5"]).toEqual({
      contextWindow: 1000000,
      maxOutput: 262144,
    });
  });

  it("builds_the_upstream_limit_for_a_model_outside_the_registry_subset", () => {
    expect(built.providers["opencode-go"]["longcat-2.6-flash-preview"]).toEqual({
      contextWindow: 1048576,
      maxOutput: 262144,
    });
  });

  it("omits_the_limit_when_it_agrees_with_the_snapshot", () => {
    // qwen3.8-flash already resolves 1000000/131072 in the tables, so the file
    // must not carry a delta for it.
    expect(built.providers["opencode-go"]["qwen3.8-flash"]).toBeUndefined();
  });

  it("resolves_the_upstream_window_through_the_reader", () => {
    // The published answer: was 200000/64000 from the default floor.
    const caps = capabilities.getCapabilitiesForModel("opencode-go", "longcat-2.5");
    expect(caps.contextWindow).toBe(1000000);
    expect(caps.maxOutput).toBe(262144);
  });

  it("keeps_modalities_for_a_model_outside_the_registry_subset", () => {
    expect(getCatalogModalities("opencode-go", "longcat-2.5")).toEqual({ vision: true });
  });

  it("reads_the_tables_alone_even_with_the_catalog_installed", () => {
    // A second run against the same file must produce the same deltas, or the
    // file erases itself: a model already covered reads as "no change".
    expect(build(upstream, entries)).toEqual(built);
  });

  it("keeps_publishing_limits_for_a_gateway_9router_does_not_register", () => {
    // The fork's custom-catalog-gateway path: a gateway outside the registry
    // gets limits filed under its own upstream id, which the reader normalizes.
    const other = { kenari: { models: { "glm-5-3-flash": { limit: { context: 1000000, output: 131072 } } } } };
    expect(build(other, entries).providers.kenari["glm-5-3-flash"]).toEqual({
      contextWindow: 1000000,
      maxOutput: 131072,
    });
  });

  it("keeps_modalities_additive_for_that_same_unregistered_gateway", () => {
    const other = { kenari: { models: { "glm-5-3-flash": { modalities: { input: ["text", "image"] } } } } };
    expect(build(other, entries).models["kenari:glm-5-3-flash"]).toEqual({ vision: true });
  });
});
