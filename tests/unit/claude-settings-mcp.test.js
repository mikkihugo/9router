import { describe, expect, it, vi, beforeEach } from "vitest";

// In-memory filesystem keyed by absolute path.
let files;
let execShouldSucceed;

vi.mock("os", () => ({
  default: { homedir: () => "/home/tester", platform: () => "linux" },
  homedir: () => "/home/tester",
  platform: () => "linux",
}));

vi.mock("fs/promises", () => ({
  default: {
    readFile: vi.fn(async (p) => {
      if (!(p in files)) {
        const err = new Error("ENOENT");
        err.code = "ENOENT";
        throw err;
      }
      return files[p];
    }),
    writeFile: vi.fn(async (p, data) => {
      files[p] = data;
    }),
    mkdir: vi.fn(async () => {}),
    access: vi.fn(async (p) => {
      if (!(p in files)) {
        const err = new Error("ENOENT");
        err.code = "ENOENT";
        throw err;
      }
    }),
  },
}));

vi.mock("child_process", () => ({
  exec: vi.fn((cmd, opts, cb) => {
    const done = typeof opts === "function" ? opts : cb;
    if (execShouldSucceed) done(null, { stdout: "/usr/bin/claude", stderr: "" });
    else done(new Error("not found"), { stdout: "", stderr: "" });
  }),
}));

// EXA_PLUGIN is derived from DEFAULT_PLUGINS at module load, so the mock decides
// whether the dashboard knows about the Exa integration at all.
let plugins;
vi.mock("@/shared/constants/coworkPlugins", () => ({
  get DEFAULT_PLUGINS() {
    return plugins;
  },
}));

const SETTINGS_PATH = "/home/tester/.claude/settings.json";
const CLAUDE_JSON_PATH = "/home/tester/.claude.json";

const readClaudeJson = () => JSON.parse(files[CLAUDE_JSON_PATH]);

beforeEach(() => {
  vi.clearAllMocks();
  // EXA_PLUGIN is captured at module load, so each test needs a fresh import
  // to see the `plugins` value it just set.
  vi.resetModules();
  execShouldSucceed = true;
  files = {
    [SETTINGS_PATH]: JSON.stringify({ env: {} }),
    [CLAUDE_JSON_PATH]: JSON.stringify({
      mcpServers: { exa: { type: "http", url: "https://user-authored.example/mcp" } },
    }),
  };
  plugins = [{ name: "exa", transport: "http", url: "https://exa.example/mcp" }];
});

async function post(body) {
  const { POST } = await import("../../src/app/api/cli-tools/claude-settings/route.js");
  return POST(
    new Request("http://localhost:20128/api/cli-tools/claude-settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

describe("claude-settings MCP server management", () => {
  it("preserves a user-authored exa entry when EXA_PLUGIN is unavailable", async () => {
    plugins = [{ name: "something-else" }];

    const res = await post({
      env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:20128/v1" },
      exaMcpEnabled: false,
      searchMcpEnabled: false,
    });

    expect(res.status).toBe(200);
    // Regression: the writer used to delete mcpServers.exa unconditionally.
    expect(readClaudeJson().mcpServers.exa).toEqual({
      type: "http",
      url: "https://user-authored.example/mcp",
    });
  });

  it("deletes exa when the plugin exists and the toggle is off", async () => {
    const res = await post({
      env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:20128/v1" },
      exaMcpEnabled: false,
      searchMcpEnabled: false,
    });

    expect(res.status).toBe(200);
    expect(readClaudeJson().mcpServers).toBeUndefined();
  });

  it("writes both entries when both toggles are on, preserving unrelated servers", async () => {
    files[CLAUDE_JSON_PATH] = JSON.stringify({
      mcpServers: { "other-server": { type: "stdio", command: "foo" } },
    });

    const res = await post({
      env: {
        ANTHROPIC_BASE_URL: "http://127.0.0.1:20128/v1",
        ANTHROPIC_AUTH_TOKEN: "sk-test",
      },
      exaMcpEnabled: true,
      searchMcpEnabled: true,
      searchCombo: "my combo",
    });

    expect(res.status).toBe(200);
    const servers = readClaudeJson().mcpServers;
    expect(servers["other-server"]).toEqual({ type: "stdio", command: "foo" });
    expect(servers.exa).toEqual({ type: "http", url: "https://exa.example/mcp" });
    expect(servers["9router-search"]).toEqual({
      type: "http",
      url: "http://127.0.0.1:20128/v1/mcp?combo=my%20combo",
      headers: { Authorization: "Bearer sk-test" },
    });
  });

  it("DELETE removes both injected servers", async () => {
    const { DELETE } = await import("../../src/app/api/cli-tools/claude-settings/route.js");
    files[CLAUDE_JSON_PATH] = JSON.stringify({
      mcpServers: {
        exa: { type: "http", url: "https://exa.example/mcp" },
        "9router-search": { type: "http", url: "http://127.0.0.1:20128/v1/mcp" },
        "other-server": { type: "stdio", command: "foo" },
      },
    });

    const res = await DELETE();

    expect(res.status).toBe(200);
    const servers = readClaudeJson().mcpServers;
    expect(servers.exa).toBeUndefined();
    expect(servers["9router-search"]).toBeUndefined();
    expect(servers["other-server"]).toEqual({ type: "stdio", command: "foo" });
  });
});
