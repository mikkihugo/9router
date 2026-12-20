import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import REGISTRY from "../../open-sse/providers/registry/index.js";
import { PROVIDERS } from "../../open-sse/providers/index.js";
import { getExecutor } from "../../open-sse/executors/index.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";

/**
 * OpenAI-compatible aggregator providers. Each was verified by probing the
 * live /v1/models endpoint: a 401 with a structured error body confirms a
 * real API behind the host, and Dahl/Kira answer 200 with no credentials.
 */
const BATCH = [
  {
    id: "dahl",
    category: "apikey",
    baseUrl: "https://inference.dahl.global/v1/chat/completions",
    modelsUrl: "https://inference.dahl.global/v1/models",
    aliases: ["dahl-inference"],
  },
  {
    id: "atria",
    category: "apikey",
    baseUrl: "https://api.atria-asi.ai/v1/chat/completions",
    modelsUrl: "https://api.atria-asi.ai/v1/models",
    aliases: ["atria-asi"],
  },
  {
    id: "agnes",
    category: "freeTier",
    baseUrl: "https://apihub.agnes-ai.com/v1/chat/completions",
    modelsUrl: "https://apihub.agnes-ai.com/v1/models",
    aliases: ["agnes-ai"],
  },
  {
    id: "bai",
    category: "apikey",
    baseUrl: "https://api.b.ai/v1/chat/completions",
    modelsUrl: "https://api.b.ai/v1/models",
    aliases: ["b-ai"],
  },
];

describe.each(BATCH)("$id provider", (p) => {
  const entry = REGISTRY.find((e) => e.id === p.id);

  it("is registered with the expected category and base URL", () => {
    expect(entry).toBeDefined();
    expect(entry.category).toBe(p.category);
    expect(PROVIDERS[p.id].baseUrl).toBe(p.baseUrl);
    expect(PROVIDERS[p.id].format).toBe("openai");
  });

  it("exposes its aliases and a UI display name", () => {
    for (const a of p.aliases) expect(entry.aliases).toContain(a);
    expect(entry.display?.name).toBeTruthy();
    expect(entry.display?.textIcon).toBeTruthy();
  });

  it("routes through the shared DefaultExecutor", () => {
    expect(getExecutor(p.id)).toBeInstanceOf(DefaultExecutor);
  });

  it("accepts arbitrary model ids via passthrough", () => {
    expect(entry.passthroughModels).toBe(true);
  });
});

describe("Atria Dawn specifics", () => {
  const entry = REGISTRY.find((e) => e.id === "atria");

  it("is named after the service, not just the host", () => {
    expect(entry.display.name).toBe("Atria Dawn");
  });

  it("pins the single documented preview model", () => {
    expect(entry.models.map((m) => m.id)).toEqual(["Atria-Dawn-Preview"]);
  });
});

describe("provider icons", () => {
  // This file lives in tests/unit/, so resolve icons against the repo root.
  const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

  it("ships a /public/providers/{id}.png for every provider in the batch", () => {
    // getProviderIconSrc() resolves /providers/{id}.png and falls back to the
    // textIcon tile when the file 404s, so a missing icon is silent in the UI.
    for (const p of BATCH.map((x) => x.id)) {
      expect(existsSync(join(REPO_ROOT, "public", "providers", `${p}.png`))).toBe(true);
    }
  });
});

const { getConnectionMock, resolveProxyMock, proxyFetchMock } = vi.hoisted(() => ({
  getConnectionMock: vi.fn(),
  resolveProxyMock: vi.fn(async () => ({ source: "none" })),
  proxyFetchMock: vi.fn(),
}));

vi.mock("@/models", () => ({ getProviderConnectionById: getConnectionMock }));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: resolveProxyMock }));
vi.mock("../../open-sse/utils/proxyFetch.js", async (importOriginal) => ({
  ...(await importOriginal()),
  proxyAwareFetch: proxyFetchMock,
}));

const { GET: getProviderModels } = await import("../../src/app/api/providers/[id]/models/route.js");
const { KEYED_OPENAI_MODELS_URL_BY_PROVIDER, clearKeyedOpenAiModelCache } = await import("../../open-sse/services/keyedOpenAiModels.js");

describe("authenticated model discovery", () => {
  beforeEach(() => {
    clearKeyedOpenAiModelCache();
    resolveProxyMock.mockResolvedValue({ source: "none" });
    proxyFetchMock.mockImplementation((url, options) => globalThis.fetch(url, options));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  // Behavioural contract: without a working resolver entry the route answers
  // 400 "Provider X does not support models listing" and live discovery fails.
  it.each(BATCH.map((p) => [p.id, p]))("resolves $id live models through the /models route", async (_id, p) => {
    const liveId = `${p.id}-live-chat-1`;
    getConnectionMock.mockResolvedValue({
      id: `conn-${p.id}`,
      provider: p.id,
      apiKey: `fixture-key-${p.id}`,
      isActive: true,
    });
    const fetchMock = vi.fn(async () => Response.json({ data: [{ id: liveId }] }));
    vi.stubGlobal("fetch", fetchMock);

    const res = await getProviderModels(new Request(`http://localhost/api/providers/conn-${p.id}/models`), {
      params: Promise.resolve({ id: `conn-${p.id}` }),
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.models.some((m) => m.id === liveId)).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(p.modelsUrl, expect.any(Object));
    const [, init] = fetchMock.mock.calls[0];
    expect(init.headers.Authorization).toBe(`Bearer fixture-key-${p.id}`);
  });

  it("registers agnes through the shared keyed OpenAI listing config", () => {
    for (const p of BATCH) {
      if (p.id === "agnes") {
        expect(KEYED_OPENAI_MODELS_URL_BY_PROVIDER[p.id]).toBe(p.modelsUrl);
      } else {
        expect(KEYED_OPENAI_MODELS_URL_BY_PROVIDER[p.id]).toBeUndefined();
      }
    }
  });
});

describe("batch invariants", () => {
  it("keeps every registry id unique", () => {
    const ids = REGISTRY.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("does not claim vision for any provider in the batch", () => {
    // These aggregators relay third-party models; none of them has documented
    // image input, so no registry entry may assert it.
    for (const p of BATCH) {
      const entry = REGISTRY.find((e) => e.id === p.id);
      expect(entry.serviceKinds ?? ["llm"]).toContain("llm");
      expect(entry.imageToTextConfig).toBeUndefined();
    }
  });
});
