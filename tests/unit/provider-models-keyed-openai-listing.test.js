// GET /api/providers/[connectionId]/models for key-listed OpenAI-style providers.
// Self-isolating: DATA_DIR points at a temp dir so seeding never touches ~/.9router.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { fetchStub } = vi.hoisted(() => ({ fetchStub: vi.fn() }));
vi.mock("../../open-sse/utils/proxyFetch.js", async (importOriginal) => ({
  ...(await importOriginal()),
  proxyAwareFetch: fetchStub,
}));

const API_KEY = "test-key";
const LIVE_MODEL_ID = "live-model-1";
const ROUTE_IMPORT_TIMEOUT_MS = 60000;
const LISTING_URL_BY_PROVIDER = {
  baidu: "https://qianfan.baidubce.com/v2/models",
  bazaarlink: "https://bazaarlink.ai/api/v1/models",
  bluesminds: "https://api.bluesminds.com/v1/models",
  deeprelay: "https://api.deeprelay.ai/v1/models",
  featherless: "https://api.featherless.ai/v1/models",
  "kilo-gateway": "https://api.kilo.ai/api/gateway/models",
  llm7: "https://api.llm7.io/v1/models",
  morph: "https://api.morphllm.com/v1/models",
  poolside: "https://inference.poolside.ai/v1/models",
  qwencloud: "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1/models",
  sambanova: "https://api.sambanova.ai/v1/models",
  sensenova: "https://token.sensenova.cn/v1/models",
  "sensenova-intl": "https://token.sensenova.ai/v1/models",
  tencent: "https://api.hunyuan.cloud.tencent.com/v1/models",
  "xiaomi-mimo": "https://api.xiaomimimo.com/v1/models",
};
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-keyed-models-"));

let GET;
let createProviderConnection;
let realFetch;

beforeAll(async () => {
  vi.stubEnv("DATA_DIR", dataDir);
  vi.resetModules();
  ({ GET } = await import("@/app/api/providers/[id]/models/route.js"));
  ({ createProviderConnection } = await import("@/models/index.js"));
}, ROUTE_IMPORT_TIMEOUT_MS);

afterAll(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  realFetch = realFetch ?? globalThis.fetch;
  fetchStub.mockReset();
  fetchStub.mockImplementation(async () => Response.json({ data: [{ id: LIVE_MODEL_ID }] }));
  vi.stubGlobal("fetch", fetchStub);
});

const listModels = async (connection) => {
  const request = new Request(`http://localhost/api/providers/${connection.id}/models`);
  return (await GET(request, { params: Promise.resolve({ id: connection.id }) })).json();
};

describe("keyed OpenAI-style model listing", () => {
  for (const [provider, listingUrl] of Object.entries(LISTING_URL_BY_PROVIDER)) {
    it(`test_listing_when_${provider}_has_a_key_calls_its_models_url_with_bearer_and_returns_live_ids`, async () => {
      const connection = await createProviderConnection({
        provider, authType: "apikey", name: `${provider}-listing-test`, apiKey: API_KEY, testStatus: "active",
      });
      const body = await listModels(connection);
      const [calledUrl, init] = fetchStub.mock.calls[0];
      expect(String(calledUrl)).toBe(listingUrl);
      expect(init.headers.Authorization).toBe(`Bearer ${API_KEY}`);
      expect(body.models.map((model) => model.id)).toContain(LIVE_MODEL_ID);
    });
  }
});
