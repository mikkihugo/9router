import { describe, expect, it, vi, beforeEach } from "vitest";

const mockGetSettings = vi.fn();
const mockGetCombos = vi.fn();
const mockIsValidApiKey = vi.fn();

vi.mock("@/lib/localDb", () => ({
  getSettings: (...args) => mockGetSettings(...args),
  getCombos: (...args) => mockGetCombos(...args),
}));

vi.mock("@/sse/services/auth.js", () => ({
  extractApiKey: (req) => {
    const auth = req.headers.get("authorization");
    if (auth?.startsWith("Bearer ")) return auth.slice(7);
    return req.headers.get("x-api-key") || null;
  },
  isValidApiKey: (...args) => mockIsValidApiKey(...args),
}));

import { handleMcp } from "../../src/sse/handlers/mcp.js";

function mcpReq(body, { url = "http://localhost:20128/v1/mcp", headers = {} } = {}) {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

describe("MCP /v1/mcp search endpoint", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSettings.mockResolvedValue({ requireApiKey: false });
    mockGetCombos.mockResolvedValue([]);
    mockIsValidApiKey.mockResolvedValue(true);
  });

  it("handles initialize, notifications/initialized, ping, and tools/list", async () => {
    const initRes = await handleMcp(
      mcpReq({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } })
    );
    expect(initRes.status).toBe(200);
    const initBody = await initRes.json();
    expect(initBody.result.protocolVersion).toBe("2025-03-26");
    expect(initBody.result.serverInfo.name).toBe("9router-search");

    const notifRes = await handleMcp(
      mcpReq({ jsonrpc: "2.0", method: "notifications/initialized" })
    );
    expect(notifRes.status).toBe(202);

    const listRes = await handleMcp(
      mcpReq({ jsonrpc: "2.0", id: 2, method: "tools/list" })
    );
    const listBody = await listRes.json();
    expect(listBody.result.tools.map((t) => t.name)).toEqual(["web_search"]);
  });

  it("negotiates protocolVersion instead of echoing an unsupported one", async () => {
    const cases = [
      ["2025-06-18", "2025-06-18"],
      ["2025-03-26", "2025-03-26"],
      ["2024-11-05", "2024-11-05"],
      ["1999-01-01", "2025-03-26"],
      ["not-a-version", "2025-03-26"],
      [undefined, "2025-03-26"],
    ];
    for (const [requested, expected] of cases) {
      const res = await handleMcp(
        mcpReq({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: requested } })
      );
      const body = await res.json();
      expect(body.result.protocolVersion).toBe(expected);
    }
  });

  it("enforces requireApiKey before allowing MCP calls", async () => {
    mockGetSettings.mockResolvedValue({ requireApiKey: true });
    mockIsValidApiKey.mockResolvedValue(false);

    const missing = await handleMcp(mcpReq({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
    expect(missing.status).toBe(401);

    const invalid = await handleMcp(
      mcpReq({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { headers: { Authorization: "Bearer bad-key" } })
    );
    expect(invalid.status).toBe(401);
  });

  it("auto-detects a search combo and forwards query + auth headers to handleSearch", async () => {
    mockGetCombos.mockResolvedValue([
      { name: "coding", models: ["openai/gpt-4o"] },
      { name: "search", models: ["serper", "tavily", "searxng"] },
    ]);

    let capturedReq = null;
    const mockSearchFn = vi.fn(async (req) => {
      capturedReq = req;
      const payload = await req.json();
      expect(payload).toEqual({
        model: "search",
        query: "minimax m4 release",
        max_results: 3,
      });
      return new Response(
        JSON.stringify({
          results: [
            {
              title: "MiniMax M4",
              url: "https://example.com/m4",
              snippet: "1M context model",
              citation: { provider: "serper" },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const res = await handleMcp(
      mcpReq(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "web_search",
            arguments: { query: "minimax m4 release", max_results: 3 },
          },
        },
        { headers: { Authorization: "Bearer sk-user-key" } }
      ),
      { searchFn: mockSearchFn }
    );

    expect(res.status).toBe(200);
    expect(capturedReq.headers.get("authorization")).toBe("Bearer sk-user-key");
    const body = await res.json();
    expect(body.result.isError).toBe(false);
    expect(body.result.content[0].text).toContain("MiniMax M4");
    expect(body.result.content[0].text).toContain("https://example.com/m4");
    expect(body.result.structuredContent.results).toHaveLength(1);
  });

  it("prefers explicit ?combo= query parameter and surfaces upstream errors as MCP isError", async () => {
    const mockSearchFn = vi.fn(async (req) => {
      const payload = await req.json();
      expect(payload.model).toBe("my-search-combo");
      return new Response(JSON.stringify({ error: { message: "All providers unavailable" } }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    });

    const res = await handleMcp(
      mcpReq(
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "web_search", arguments: { query: "test" } },
        },
        { url: "http://localhost:20128/v1/mcp?combo=my-search-combo" }
      ),
      { searchFn: mockSearchFn }
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("All providers unavailable");
  });
});
