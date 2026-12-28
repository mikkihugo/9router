import { describe, expect, it } from "vitest";
import { buildUsageGroups, USAGE_VALUE_COLUMNS } from "@/shared/utils/usageGrouping.js";
import { apiKeyDigest } from "@/lib/db/repos/usageRepo.js";

const groupOrder = (groups) => groups.map(({ groupKey }) => groupKey);

const groupingColumns = ["keyName", "rawModel", "accountName", "endpoint"];

describe.each(groupingColumns)("Usage grouped by %s", (column) => {
  const data = {
    a1: { [column]: "alice", requests: 2, cost: 26 },
    a2: { [column]: "alice", requests: 2, cost: 34 },
    b1: { [column]: "bob", requests: 3, cost: 50 },
    c1: { [column]: "carol", requests: 1, cost: 1 },
  };
  const build = (field, order) => buildUsageGroups(data, {}, field, order, column);

  it("ranks by the displayed total cost in both directions", () => {
    expect(build("cost", "desc").map(({ groupKey, summary }) => [groupKey, summary.cost]))
      .toEqual([["alice", 60], ["bob", 50], ["carol", 1]]);
    expect(groupOrder(build("cost", "asc"))).toEqual(["carol", "bob", "alice"]);
  });

  it("ranks by total requests, not the largest detail row", () => {
    expect(groupOrder(build("requests", "desc"))).toEqual(["alice", "bob", "carol"]);
  });
});

describe("Usage table sort fields", () => {
  it("wires Costs view input and output headers to cost fields", () => {
    expect(USAGE_VALUE_COLUMNS.costs.map(({ field }) => field))
      .toEqual(["inputCost", "cachedCost", "outputCost", "cost"]);
  });

  it("preserves detail sorting while sorting the group summaries", () => {
    const groups = buildUsageGroups({
      a: { keyName: "alice", requests: 2 },
      b: { keyName: "alice", requests: 1 },
    }, {}, "requests", "asc", "keyName");
    expect(groups[0].items.map(({ key }) => key)).toEqual(["b", "a"]);
  });

  it("keeps first-row ordering for a detail-only column", () => {
    const groups = buildUsageGroups({
      a: { keyName: "alice", rawModel: "model-b" },
      b: { keyName: "bob", rawModel: "model-a" },
    }, {}, "rawModel", "asc", "keyName");
    expect(groupOrder(groups)).toEqual(["bob", "alice"]);
  });

  it("orders missing last-used values before dates when ascending and after when descending", () => {
    const data = {
      a: { keyName: "alice", lastUsed: "2026-01-02" },
      b: { keyName: "bob", lastUsed: null },
      c: { keyName: "carol", lastUsed: "2026-01-03" },
    };
    expect(groupOrder(buildUsageGroups(data, {}, "lastUsed", "asc", "keyName")))
      .toEqual(["bob", "alice", "carol"]);
    expect(groupOrder(buildUsageGroups(data, {}, "lastUsed", "desc", "keyName")))
      .toEqual(["carol", "alice", "bob"]);
  });

  it("orders displayed group names rather than raw account names", () => {
    const data = {
      a: { accountName: "Zed" },
      b: { connectionId: "example-connection" },
    };
    expect(groupOrder(buildUsageGroups(data, {}, "accountName", "asc", "accountName")))
      .toEqual(["Account example-...", "Zed"]);
  });

  it.each(["inputCost", "outputCost"])("ranks by summed %s rather than token count", (field) => {
    const data = {
      a1: { keyName: "alice", promptTokens: 60, completionTokens: 60, cost: 60 },
      a2: { keyName: "alice", promptTokens: 60, completionTokens: 60, cost: 60 },
      b1: { keyName: "bob", promptTokens: 100, completionTokens: 100, cost: 200 },
    };
    expect(groupOrder(buildUsageGroups(data, {}, field, "desc", "keyName"))).toEqual(["bob", "alice"]);
  });
});

describe("API-key groups whose name and mask collide", () => {
  it("keeps keys apart by full apiKeyId even when the first six id characters match", () => {
    const item = (apiKeyId, promptTokens) => ({
      keyName: "sk-machi***1111", apiKeyMasked: "sk-machi***1111", apiKeyId,
      rawModel: "gpt-4", provider: "openai", requests: 1, promptTokens, completionTokens: 0, cost: 0,
    });
    const groups = buildUsageGroups(
      { a: item("2c26faaaaaaaaaaaaaaaaaaa", 10), b: item("2c26fabbbbbbbbbbbbbbbbbb", 20) },
      {}, "totalTokens", "desc", "keyName",
    );
    expect(groups.map((group) => group.summary.promptTokens).sort((x, y) => x - y)).toEqual([10, 20]);
  });

  it("labels colliding groups with an id prefix long enough to tell them apart", () => {
    const item = (apiKeyId) => ({ keyName: "sk-machi***1111", apiKeyMasked: "sk-machi***1111", apiKeyId, requests: 1 });
    const groups = buildUsageGroups(
      { a: item("2c26faaaaaaaaaaaaaaaaaaa"), b: item("2c26fabbbbbbbbbbbbbbbbbb") },
      {}, "keyName", "asc", "keyName",
    );
    expect(groups.map((group) => group.groupKey)).toEqual([
      "sk-machi***1111 (sk-machi***1111) #2c26faa",
      "sk-machi***1111 (sk-machi***1111) #2c26fab",
    ]);
  });
});

describe("API-key grouping with real HMAC digests", () => {
  it("keeps same-mask keys sk-machine-aaaaaa-1111 and sk-machine-bbbbbb-1111 in two groups", async () => {
    const entry = async (apiKey, promptTokens) => ({
      apiKeyId: await apiKeyDigest(apiKey),
      apiKeyMasked: "sk-machi***1111",
      keyName: "sk-machi***1111",
      rawModel: "gpt-4",
      provider: "openai",
      requests: 1,
      promptTokens,
    });
    const groups = buildUsageGroups(
      { a: await entry("sk-machine-aaaaaa-1111", 10), b: await entry("sk-machine-bbbbbb-1111", 20) },
      {}, "totalTokens", "desc", "keyName",
    );

    expect(groups).toHaveLength(2);
    expect(new Set(groups.map((group) => group.groupId)).size).toBe(2);
    expect(groups.every((group) => group.groupKey.includes("sk-machi***1111"))).toBe(true);
    expect(groups.map((group) => group.summary.promptTokens).sort((x, y) => x - y)).toEqual([10, 20]);
  });

  it("still merges rows for the same key across models into one keyName group", async () => {
    const apiKeyId = await apiKeyDigest("sk-machine-aaaaaa-1111");
    const row = (model, requests) => ({
      apiKeyId, apiKeyMasked: "sk-machi***1111", keyName: "sk-machi***1111",
      rawModel: model, provider: "openai", requests,
    });
    const groups = buildUsageGroups(
      { a: row("gpt-4", 2), b: row("gpt-5", 3) },
      {}, "requests", "desc", "keyName",
    );

    expect(groups).toHaveLength(1);
    expect(groups[0].summary.requests).toBe(5);
  });
});
