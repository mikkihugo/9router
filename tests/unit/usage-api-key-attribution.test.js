import { createHash, createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

let tempDir;
let db;

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-api-key-"));
  process.env.DATA_DIR = tempDir;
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

    const digest = apiKeyDigest(apiKey);
    const plainSha = createHash("sha256").update(apiKey).digest("hex").slice(0, 24);
    const directHmac = createHmac("sha256", "test-usage-secret-a").update(apiKey).digest("hex").slice(0, 24);

    expect(digest).toMatch(/^[0-9a-f]{24}$/);
    expect(digest).not.toBe(plainSha);
    expect(digest).not.toBe(directHmac);
    expect(apiKeyDigest(`  ${apiKey}  `)).toBe(digest);

    process.env.API_KEY_SECRET = "test-usage-secret-b";
    expect(apiKeyDigest(apiKey)).not.toBe(digest);
    expect(apiKeyDigest("")).toBeNull();
    expect(apiKeyDigest(null)).toBeNull();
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
});
