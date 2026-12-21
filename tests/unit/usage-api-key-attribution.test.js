import { createHash, createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const metaHook = vi.hoisted(() => ({ onEmptyRead: null, beforeCas: null }));

vi.mock("@/lib/db/helpers/metaStore.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getMeta: async (key, fallback) => {
      const value = await actual.getMeta(key, fallback);
      if (value === fallback && metaHook.onEmptyRead) await metaHook.onEmptyRead(key);
      return value;
    },
    compareAndSetMeta: async (key, expectedValue, value) => {
      if (metaHook.beforeCas) await metaHook.beforeCas(key, expectedValue);
      return actual.compareAndSetMeta(key, expectedValue, value);
    },
  };
});

let tempDir;
let db;

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-api-key-"));
  process.env.DATA_DIR = tempDir;
  delete process.env.API_KEY_SECRET;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
});

afterEach(() => {
  delete process.env.DATA_DIR;
  delete process.env.API_KEY_SECRET;
});

describe("Usage stats API key attribution", () => {
  it("keeps API keys with the same masked prefix in separate buckets", async () => {
    // Same masked prefix AND suffix ("sk-machi***1111"): buckets must use the
    // full-key digest, not the display mask, to stay separate.
    const apiKeyA = "sk-machine-aaaaaa-1111";
    const apiKeyB = "sk-machine-bbbbbb-1111";

    await db.saveRequestUsage({
      provider: "openai",
      model: "gpt-4",
      connectionId: "c1",
      apiKey: apiKeyA,
      tokens: { prompt_tokens: 10, completion_tokens: 5 },
      endpoint: "/v1/chat",
      status: "ok",
    });

    await db.saveRequestUsage({
      provider: "openai",
      model: "gpt-4",
      connectionId: "c1",
      apiKey: apiKeyB,
      tokens: { prompt_tokens: 20, completion_tokens: 10 },
      endpoint: "/v1/chat",
      status: "ok",
    });

    const stats = await db.getUsageStats("24h");
    const apiKeyEntries = Object.values(stats.byApiKey);

    expect(apiKeyEntries).toHaveLength(2);

    expect(
      apiKeyEntries
        .map((entry) => entry.promptTokens)
        .sort((a, b) => a - b)
    ).toEqual([10, 20]);
  });

  it("keys usage buckets with an HMAC subkey digest instead of unsalted sha256", async () => {
    const apiKey = "sk-low-entropy-1234";
    process.env.API_KEY_SECRET = "test-usage-secret-a";
    const { apiKeyDigest } = await import("@/lib/db/repos/usageRepo.js");

    const digest = await apiKeyDigest(apiKey);
    const plainSha = createHash("sha256").update(apiKey).digest("hex").slice(0, 24);
    const directHmac = createHmac("sha256", "test-usage-secret-a").update(apiKey).digest("hex").slice(0, 24);

    expect(digest).toMatch(/^[0-9a-f]{24}$/);
    expect(digest).not.toBe(plainSha);
    expect(digest).not.toBe(directHmac);
    expect(await apiKeyDigest(`  ${apiKey}  `)).toBe(digest);

    process.env.API_KEY_SECRET = "test-usage-secret-b";
    expect(await apiKeyDigest(apiKey)).not.toBe(digest);
    expect(await apiKeyDigest("")).toBeNull();
    expect(await apiKeyDigest(null)).toBeNull();
  });

  it("does not expose the unsalted sha256 prefix in getUsageStats bucket keys", async () => {
    const apiKey = "sk-low-entropy-5678";
    process.env.API_KEY_SECRET = "test-usage-secret-a";
    await db.saveRequestUsage({
      provider: "openai",
      model: "gpt-4",
      connectionId: "c1",
      apiKey,
      tokens: { prompt_tokens: 7, completion_tokens: 3 },
      endpoint: "/v1/chat",
      status: "ok",
    });

    const plainPrefix = createHash("sha256").update(apiKey).digest("hex").slice(0, 24);
    const stats = await db.getUsageStats("24h");
    expect(Object.keys(stats.byApiKey).join(" ")).not.toContain(plainPrefix);
  });

  it("uses a persisted per-install random secret and warns once when API_KEY_SECRET is unset", async () => {
    const apiKey = "sk-low-entropy-unset-secret";
    const publicDefaultSubkey = createHmac("sha256", "endpoint-proxy-api-key-secret")
      .update("usage-bucket-v1")
      .digest();
    const publicDefaultDigest = createHmac("sha256", publicDefaultSubkey)
      .update(apiKey)
      .digest("hex")
      .slice(0, 24);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const firstModule = await import("@/lib/db/repos/usageRepo.js");
    const firstDigest = await firstModule.apiKeyDigest(apiKey);
    const stats = await db.getUsageStats("24h");

    expect(firstDigest).toMatch(/^[0-9a-f]{24}$/);
    expect(firstDigest).not.toBe(publicDefaultDigest);
    expect(await firstModule.apiKeyDigest(apiKey)).toBe(firstDigest);

    const secretWarnings = () => warn.mock.calls
      .map((args) => args.join(" "))
      .filter((line) => line.includes("API_KEY_SECRET"));
    expect(secretWarnings()).toHaveLength(1);
    expect(secretWarnings()[0]).not.toContain(firstDigest);
    expect(JSON.stringify(stats)).not.toContain(firstDigest);

    // Simulate a process restart: fresh module state against the same DATA_DIR.
    vi.resetModules();
    const reloadedModule = await import("@/lib/db/repos/usageRepo.js");
    expect(await reloadedModule.apiKeyDigest(apiKey)).toBe(firstDigest);
    expect(secretWarnings()).toHaveLength(2);
  });

  it("adopts a concurrent first-boot writer's secret instead of overwriting it with setMeta upsert", async () => {
    const apiKey = "sk-race-check-key";
    const rivalSecretHex = "ab".repeat(32);
    const rivalSubkey = createHmac("sha256", Buffer.from(rivalSecretHex, "hex"))
      .update("usage-bucket-v1")
      .digest();
    const expectedRivalDigest = createHmac("sha256", rivalSubkey)
      .update(apiKey)
      .digest("hex")
      .slice(0, 24);

    const { getAdapter } = await import("@/lib/db/driver.js");
    const adapter = await getAdapter();
    adapter.run("DELETE FROM _meta WHERE key = ?", ["usageBucketHmacSecret"]);
    let injectedRival = false;
    metaHook.onEmptyRead = async (key) => {
      if (key !== "usageBucketHmacSecret" || injectedRival) return;
      injectedRival = true;
      // A rival process commits its valid secret after our empty read.
      adapter.run("INSERT OR IGNORE INTO _meta(key, value) VALUES(?, ?)", [key, rivalSecretHex]);
    };

    try {
      const { apiKeyDigest } = await import("@/lib/db/repos/usageRepo.js");
      const digest = await apiKeyDigest(apiKey);

      expect(injectedRival).toBe(true);
      expect(adapter.get("SELECT value FROM _meta WHERE key = ?", ["usageBucketHmacSecret"]).value)
        .toBe(rivalSecretHex);
      expect(digest).toBe(expectedRivalDigest);
    } finally {
      metaHook.onEmptyRead = null;
    }
  });

  it("replaces a malformed stored secret via compare-and-set without clobbering a concurrent valid repair", async () => {
    const apiKey = "sk-malformed-secret-key";
    const rivalSecretHex = "cd".repeat(32);
    const { getAdapter } = await import("@/lib/db/driver.js");
    const adapter = await getAdapter();
    adapter.run("DELETE FROM _meta WHERE key = ?", ["usageBucketHmacSecret"]);
    adapter.run("INSERT INTO _meta(key, value) VALUES(?, ?)", ["usageBucketHmacSecret", "not-64-hex"]);

    metaHook.beforeCas = async (key, expectedValue) => {
      // A rival repairs the malformed row before our CAS executes.
      adapter.run("UPDATE _meta SET value = ? WHERE key = ? AND value = ?", [rivalSecretHex, key, expectedValue]);
    };

    try {
      const { apiKeyDigest } = await import("@/lib/db/repos/usageRepo.js");
      const expectedSubkey = createHmac("sha256", Buffer.from(rivalSecretHex, "hex"))
        .update("usage-bucket-v1")
        .digest();
      const expectedDigest = createHmac("sha256", expectedSubkey)
        .update(apiKey)
        .digest("hex")
        .slice(0, 24);

      expect(await apiKeyDigest(apiKey)).toBe(expectedDigest);
      expect(adapter.get("SELECT value FROM _meta WHERE key = ?", ["usageBucketHmacSecret"]).value)
        .toBe(rivalSecretHex);
    } finally {
      metaHook.beforeCas = null;
    }
  });
});
