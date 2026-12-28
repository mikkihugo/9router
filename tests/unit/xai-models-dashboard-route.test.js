// GET /api/providers/[connectionId]/models for an xai connection.
// Self-isolating: DATA_DIR points at a temp dir so seeding never touches ~/.9router.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const LIVE_CATALOG = {
  data: [
    { id: "grok-4.7", aliases: ["grok-4.7-latest"], context_length: 500000 },
    { id: "grok-imagine-image", context_length: 16000 },
  ],
};
const { fetchStub } = vi.hoisted(() => ({ fetchStub: vi.fn() }));
// The module, not global fetch: proxyAwareFetch keeps its own reference to the
// original, so a stubbed global would let the request reach api.x.ai.
vi.mock("../../open-sse/utils/proxyFetch.js", async (importOriginal) => ({
  ...(await importOriginal()),
  proxyAwareFetch: fetchStub,
}));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-xai-models-"));

let GET;
let connection;
let oauthConnection;

// Importing the route pulls in the DB layer and every resolver.
const ROUTE_IMPORT_TIMEOUT_MS = 60000;

// Imports must be dynamic so DATA_DIR is set before the DB layer loads.
beforeAll(async () => {
  vi.stubEnv("DATA_DIR", dataDir);
  vi.resetModules();
  ({ GET } = await import("@/app/api/providers/[id]/models/route.js"));
  const { createProviderConnection } = await import("@/models/index.js");
  connection = await createProviderConnection({
    provider: "xai", authType: "apikey", name: "xai-models-test", apiKey: "test-key", testStatus: "active",
  });
  oauthConnection = await createProviderConnection({
    provider: "xai",
    authType: "oauth",
    name: "xai-oauth-models-test",
    email: "oauth-models@example.com",
    accessToken: "old-access-token",
    refreshToken: "old-refresh-token",
    testStatus: "active",
  });
}, ROUTE_IMPORT_TIMEOUT_MS);

afterAll(() => {
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // best effort — the OS temp dir is cleaned up anyway
  }
  vi.unstubAllEnvs();
});

beforeEach(() => {
  fetchStub.mockReset();
  fetchStub.mockImplementation(async () => Response.json(LIVE_CATALOG));
});

const listModels = async (target = connection) => {
  const request = new Request(`http://localhost/api/providers/${target.id}/models`);
  return (await GET(request, { params: Promise.resolve({ id: target.id }) })).json();
};

describe("xai dashboard model listing", () => {
  it("test_listing_when_the_connection_names_a_proxy_pool_hands_the_pool_to_the_fetch", async () => {
    const { createProviderConnection } = await import("@/models/index.js");
    const pooled = await createProviderConnection({
      provider: "xai", authType: "apikey", name: "xai-pool-test", apiKey: "pool-key", testStatus: "active",
      providerSpecificData: { proxyPoolId: "pool-that-does-not-resolve" },
    });
    await listModels(pooled);
    // proxyAwareFetch refuses a strict pool that resolved to nothing only when it
    // is told a proxy was intended; a missing pool id would reach api.x.ai direct.
    expect(fetchStub.mock.calls[0][2].proxyPoolId).toBe("pool-that-does-not-resolve");
  });

  it("test_listing_when_xai_drops_a_curated_model_does_not_show_it", async () => {
    const ids = (await listModels()).models.map((model) => model.id);
    // grok-3 is a curated chat model the live catalog does not list: the live
    // catalog owns the chat lineup, so it leaves the listing.
    expect(ids).not.toContain("grok-3");
    expect(ids).toContain("grok-4.7");
  });

  it("test_listing_when_the_live_catalog_omits_a_kind_keeps_the_curated_entry", async () => {
    const ids = (await listModels()).models.map((model) => model.id);
    // The stt/tts/media models live on their own endpoints, so the curated
    // entries stay the fallback for them.
    expect(ids).toContain("grok-voice-transcribe-2.0");
    expect(ids).toContain("grok-tts");
    expect(ids).toContain("grok-imagine-video");
  });

  it("test_listing_when_the_live_catalog_answers_publishes_its_context_window", async () => {
    const models = (await listModels()).models;
    expect(models.find((model) => model.id === "grok-4.7").contextLength).toBe(500000);
  });

  it("test_listing_when_xai_refuses_falls_back_to_the_curated_catalog", async () => {
    fetchStub.mockImplementation(async () => new Response(null, { status: 500 }));
    const body = await listModels();
    expect(body.warning).toContain("500");
    expect(body.models.map((model) => model.id)).toContain("grok-4.7");
    expect(body.models.map((model) => model.id)).toContain("grok-3");
  });

  it("test_listing_when_the_oauth_refresh_fails_keeps_the_upstream_body_out_of_the_response", async () => {
    // The token endpoint error body can carry the account, the team or a
    // request id: none of it may reach the log or the API response.
    const sensitive = "acct-9f31c2@example.com";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    fetchStub.mockImplementation(async () => new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ error: "invalid_grant", error_description: `account ${sensitive}` }),
      { status: 400, headers: { "content-type": "application/json" } },
    )));

    try {
      const body = await listModels(oauthConnection);
      expect(JSON.stringify(body)).not.toContain(sensitive);
      const logged = JSON.stringify([...warnSpy.mock.calls, ...errorSpy.mock.calls]);
      expect(logged).not.toContain(sensitive);
    } finally {
      vi.unstubAllGlobals();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("test_listing_when_asked_twice_asks_xai_twice", async () => {
    await listModels();
    await listModels();
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });
});
