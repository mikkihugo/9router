// Offline tests for the `muse` provider's opt-in local Muse Code CLI transport
// (`providerSpecificData.authMode === "muse-cli"`). Drives the real handleChatCore
// routing, translation and stream pipeline with only `@muse-code/sdk` mocked —
// no `muse` process, no network, no subscription tokens spent.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { describe, it, expect, vi, beforeEach } from "vitest";

const { spawnMock, listModelsMock, closeMock, getProviderConnectionsMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  listModelsMock: vi.fn(),
  closeMock: vi.fn(),
  getProviderConnectionsMock: vi.fn(async () => []),
}));

vi.mock("@muse-code/sdk", () => ({
  MuseClient: {
    spawn: spawnMock,
  },
}));

vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(),
    logRawRequest: vi.fn(),
    logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(),
    logConvertedResponse: vi.fn(),
    logError: vi.fn(),
  }),
}));

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(() => ({ finish: vi.fn(), touch: vi.fn() })),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
  saveUsageStats: vi.fn(async () => {}),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: getProviderConnectionsMock,
  getCombos: vi.fn(async () => []),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
}));

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
const { resolveTransport } = await import("../../open-sse/services/provider.js");
const {
  resetMuseCliHostForTests,
  buildMuseCliChildEnv,
  ensureMuseCliHost,
  prepareMuseCliHostDirs,
  assertMuseCliDirPlacement,
  sweepStaleMuseWorkspaces,
} = await import("../../open-sse/services/museCliHost.js");
const { getWritableDataDir } = await import("../../open-sse/utils/writableDataDir.js");
const { resolveMuseCliModels, clearMuseCliModelCache } = await import("../../open-sse/services/museCliModels.js");
const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");
const { MUSE_CLI_CONFIG } = await import("../../open-sse/config/runtimeConfig.js");
const { MUSE_CLI_TRANSPORT, isMuseCliConnection } = await import("../../open-sse/services/museCli.js");

const CLI_CREDENTIALS = () => ({
  authType: "apikey",
  apiKey: "",
  connectionId: "conn-muse-cli",
  providerSpecificData: { authMode: "muse-cli" },
});

function makeTurn({ deltas = [], terminal = "completed", error = null, usage = null } = {}) {
  return {
    turnId: "turn-1",
    deltas: async function* () {
      for (const delta of deltas) yield delta;
    },
    items: async function* () {},
    completed: Promise.resolve({
      kind: "completed",
      params: { terminal, error, usage, finishReason: terminal === "completed" ? "stop" : undefined },
    }),
    interrupt: vi.fn(async () => ({})),
    cancel: vi.fn(async () => ({})),
  };
}

function mockSdkSession({ turn, models = [] } = {}) {
  const sendUserTurn = vi.fn(async () => turn || makeTurn());
  const setModel = vi.fn(async () => ({}));
  const startSession = vi.fn(async () => ({
    sessionId: "sess-1",
    sendUserTurn,
    setModel,
    onApproval: vi.fn(),
  }));
  listModelsMock.mockResolvedValue({ models });
  spawnMock.mockResolvedValue({
    startSession,
    listModels: listModelsMock,
    close: closeMock,
  });
  return { startSession, sendUserTurn, setModel };
}

const silentLog = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

describe("muse-cli transport selection", () => {
  it("selects the SDK transport for muse-cli connections regardless of client wire format", () => {
    const creds = CLI_CREDENTIALS();
    expect(resolveTransport("muse", "openai", creds)).toMatchObject({
      format: "openai",
      baseUrl: "muse-cli://sdk",
    });
    expect(resolveTransport("muse", "openai-responses", creds)).toMatchObject({
      format: "openai",
      baseUrl: "muse-cli://sdk",
    });
  });

  it("keeps HTTP transports unchanged for API-key and OAuth muse connections", () => {
    expect(resolveTransport("muse", "openai", { apiKey: "sk-test", providerSpecificData: {} })?.baseUrl)
      .toBe("https://api.meta.ai/v1/chat/completions");
    expect(resolveTransport("muse", "openai", { accessToken: "LLM|sub", providerSpecificData: {} })?.baseUrl)
      .toBe("https://api.meta.ai/v1/chat/completions");
    expect(resolveTransport("muse", "openai-responses", { accessToken: "LLM|sub", providerSpecificData: {} })?.baseUrl)
      .toBe("https://api.meta.ai/v1/responses");
  });
});

describe("muse-cli text-only execution (mocked SDK)", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    getProviderConnectionsMock.mockResolvedValue([]);
    clearMuseCliModelCache();
    await resetMuseCliHostForTests();
  });

  it("streams agentMessage text deltas as OpenAI chat SSE and skips reasoning deltas", async () => {
    const { sendUserTurn, startSession } = mockSdkSession({
      turn: makeTurn({
        deltas: [
          { itemId: "item-1", delta: "Hello" },
          { itemId: "item-1", field: "summary.0", delta: "secret reasoning" },
          { itemId: "item-1", delta: " world" },
        ],
        usage: { inputTokens: 12, outputTokens: 4, cachedTokens: 0 },
      }),
    });

    const result = await handleChatCore({
      body: { model: "muse/muse-spark-1.3", stream: true, messages: [{ role: "user", content: "Say hello" }] },
      modelInfo: { provider: "muse", model: "muse-spark-1.3" },
      credentials: CLI_CREDENTIALS(),
      connectionId: "conn-muse-cli",
      sourceFormatOverride: "openai",
      log: silentLog,
    });

    expect(result.success).toBe(true);
    const sse = await result.response.text();
    expect(startSession).toHaveBeenCalledWith(expect.objectContaining({
      approvalMode: "denyUnmatched",
      workspaceRoot: expect.any(String),
    }));
    expect(sendUserTurn).toHaveBeenCalledWith(expect.objectContaining({
      input: [{ type: "text", text: expect.stringContaining("Say hello") }],
    }));
    expect(sse).toContain('"role":"assistant"');
    expect(sse).toContain('"content":"Hello"');
    expect(sse).toContain('"content":" world"');
    expect(sse).not.toContain("secret reasoning");
    expect(sse).toContain('"finish_reason":"stop"');
    // 9router's passthrough stream adds BUFFER_TOKENS (2000) to prompt_tokens.
    expect(sse).toContain('"prompt_tokens":2012');
    expect(sse).toContain('"completion_tokens":4');
    expect(sse.trim().endsWith("data: [DONE]")).toBe(true);
  });

  it("converts Responses client requests to an MSP prompt and streams Responses SSE back", async () => {
    const { sendUserTurn } = mockSdkSession({
      turn: makeTurn({ deltas: [{ itemId: "item-1", delta: "Pong" }] }),
    });

    const result = await handleChatCore({
      body: {
        model: "muse/muse-spark-1.3",
        stream: true,
        instructions: "Be terse",
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Ping" }] }],
      },
      modelInfo: { provider: "muse", model: "muse-spark-1.3" },
      credentials: CLI_CREDENTIALS(),
      connectionId: "conn-muse-cli",
      sourceFormatOverride: "openai-responses",
      log: silentLog,
    });

    expect(result.success).toBe(true);
    const sse = await result.response.text();
    const prompt = sendUserTurn.mock.calls[0][0].input[0].text;
    expect(prompt).toContain("Be terse");
    expect(prompt).toContain("Ping");
    expect(sse).toContain("response.output_text.delta");
    expect(sse).toContain('"delta":"Pong"');
    expect(sse).toContain("response.completed");
  });

  it("returns a JSON chat completion for non-streaming clients", async () => {
    mockSdkSession({
      turn: makeTurn({ deltas: [{ itemId: "item-1", delta: "Hello" }, { itemId: "item-1", delta: " world" }] }),
    });

    const result = await handleChatCore({
      body: { model: "muse/muse-spark-1.3", stream: false, messages: [{ role: "user", content: "Say hello" }] },
      modelInfo: { provider: "muse", model: "muse-spark-1.3" },
      credentials: CLI_CREDENTIALS(),
      connectionId: "conn-muse-cli",
      sourceFormatOverride: "openai",
      log: silentLog,
    });

    expect(result.success).toBe(true);
    const json = await result.response.json();
    expect(json.object).toBe("chat.completion");
    expect(json.choices[0].message).toEqual({ role: "assistant", content: "Hello world" });
    expect(json.choices[0].finish_reason).toBe("stop");
  });

  it.each([
    ["tool declarations", { messages: [{ role: "user", content: "hi" }], tools: [{ type: "function", function: { name: "bash", parameters: { type: "object" } } }] }],
    ["tool choice", { messages: [{ role: "user", content: "hi" }], tool_choice: "required" }],
    ["tool result history", { messages: [{ role: "user", content: "hi" }, { role: "tool", tool_call_id: "call_1", content: "ok" }] }],
    ["Responses function tools", { input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }], tools: [{ type: "function", name: "bash", parameters: { type: "object" } }] }],
  ])("rejects requests with %s with HTTP 400 before spawning the SDK", async (_label, body) => {
    const result = await handleChatCore({
      body: { model: "muse/muse-spark-1.3", stream: true, ...body },
      modelInfo: { provider: "muse", model: "muse-spark-1.3" },
      credentials: CLI_CREDENTIALS(),
      connectionId: "conn-muse-cli",
      sourceFormatOverride: body.input ? "openai-responses" : "openai",
      log: silentLog,
    });

    expect(result.success).toBe(false);
    expect(result.status).toBe(400);
    expect(result.error).toContain("tools not supported by muse-cli yet");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("surfaces SDK host spawn failure as a 502 with the cause", async () => {
    spawnMock.mockRejectedValue(new Error("Muse host exited (code 1): sign in required"));

    const result = await handleChatCore({
      body: { model: "muse/muse-spark-1.3", stream: true, messages: [{ role: "user", content: "hi" }] },
      modelInfo: { provider: "muse", model: "muse-spark-1.3" },
      credentials: CLI_CREDENTIALS(),
      connectionId: "conn-muse-cli",
      sourceFormatOverride: "openai",
      log: silentLog,
    });

    expect(result.success).toBe(false);
    expect(result.status).toBe(502);
    expect(result.error).toContain("muse-cli");
    expect(result.error).toContain("sign in required");
  });

  it("surfaces mid-turn terminal failure as an error, never a fake stop", async () => {
    mockSdkSession({
      turn: makeTurn({
        deltas: [],
        terminal: "failed",
        error: { kind: "modelError", message: "quota exhausted", retryable: true },
      }),
    });

    const result = await handleChatCore({
      body: { model: "muse/muse-spark-1.3", stream: false, messages: [{ role: "user", content: "hi" }] },
      modelInfo: { provider: "muse", model: "muse-spark-1.3" },
      credentials: CLI_CREDENTIALS(),
      connectionId: "conn-muse-cli",
      sourceFormatOverride: "openai",
      log: silentLog,
    });

    expect(result.success).toBe(false);
    expect(result.status).toBe(502);
    expect(result.error).toContain("quota exhausted");
  });

  it("reuses one host across turns and respawns after the host dies", async () => {
    let closeFirst;
    const firstClosed = new Promise((resolve) => { closeFirst = resolve; });
    const first = mockSdkSession({ turn: makeTurn({ deltas: [{ itemId: "i", delta: "one" }] }) });
    spawnMock.mockResolvedValueOnce({
      startSession: first.startSession,
      listModels: listModelsMock,
      close: closeMock,
      closed: firstClosed,
    });

    const makeReq = () => handleChatCore({
      body: { model: "muse/muse-spark-1.3", stream: true, messages: [{ role: "user", content: "hi" }] },
      modelInfo: { provider: "muse", model: "muse-spark-1.3" },
      credentials: CLI_CREDENTIALS(),
      connectionId: "conn-muse-cli",
      sourceFormatOverride: "openai",
      log: silentLog,
    });

    await (await makeReq()).response.text();
    await (await makeReq()).response.text();
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(first.startSession).toHaveBeenCalledTimes(1);

    closeFirst();
    await new Promise((resolve) => setTimeout(resolve, 0));
    mockSdkSession({ turn: makeTurn({ deltas: [{ itemId: "i", delta: "two" }] }) });
    await (await makeReq()).response.text();
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it("lists models for muse-cli connections via the SDK catalog, falling back to static rows", async () => {
    listModelsMock.mockResolvedValue({
      models: [{
        modelId: "muse-spark-1.3",
        displayLabel: "Muse Spark 1.3",
        contextLimit: 1000000,
        outputLimit: 128000,
        variants: ["low", "high", "max"],
      }],
    });
    const live = await resolveMuseCliModels();
    expect(spawnMock).toHaveBeenCalledWith(expect.objectContaining({
      args: expect.arrayContaining(["serve"]),
    }));
    expect(live.models).toEqual([{
      id: "muse-spark-1.3",
      name: "Muse Spark 1.3",
      capabilities: expect.objectContaining({
        reasoning: true,
        thinkingFormat: "openai",
        contextWindow: 1000000,
        maxOutput: 128000,
      }),
      contextLength: 1000000,
      maxOutputTokens: 128000,
      thinking_levels: ["low", "high", "max"],
    }]);

    clearMuseCliModelCache();
    await resetMuseCliHostForTests();
    spawnMock.mockRejectedValue(new Error("muse binary not found"));
    const failed = await resolveMuseCliModels();
    expect(failed.models).toEqual([]);
    expect(failed.warning).toContain("muse binary not found");

    // /v1/models serves the static muse catalog when the CLI listing fails.
    getProviderConnectionsMock.mockResolvedValue([{
      id: "conn-muse-cli",
      provider: "muse",
      isActive: true,
      providerSpecificData: { authMode: "muse-cli" },
    }]);
    const published = await buildModelsList(["llm"]);
    expect(published.some((m) => m.id === "muse/muse-spark-1.3")).toBe(true);
  });

  it("remembers a failed CLI listing for the base 60 s cooldown instead of respawning per request", async () => {
    spawnMock.mockRejectedValue(new Error("muse binary not found"));

    const first = await resolveMuseCliModels();
    const second = await resolveMuseCliModels();

    expect(first.warning).toContain("muse binary not found");
    expect(second.warning).toBe(first.warning);
    expect(spawnMock).toHaveBeenCalledTimes(1);

    clearMuseCliModelCache();
    await resolveMuseCliModels();
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it("probes models with every restrictive flag, an empty non-CWD workspace, and the shared turn host", async () => {
    const gatewayCwd = process.cwd();
    const previousTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = path.join(os.tmpdir(), "parent-tmp-should-be-overridden");
    const { sendUserTurn } = mockSdkSession({
      turn: makeTurn({ deltas: [{ itemId: "i", delta: "ok" }] }),
      models: [{ modelId: "muse-spark-1.3", displayLabel: "Muse Spark 1.3" }],
    });

    const { models } = await resolveMuseCliModels();
    expect(models.map((m) => m.id)).toEqual(["muse-spark-1.3"]);

    const result = await handleChatCore({
      body: { model: "muse/muse-spark-1.3", stream: true, messages: [{ role: "user", content: "hi" }] },
      modelInfo: { provider: "muse", model: "muse-spark-1.3" },
      credentials: CLI_CREDENTIALS(),
      connectionId: "conn-muse-cli",
      sourceFormatOverride: "openai",
      log: silentLog,
    });
    await result.response.text();

    expect(sendUserTurn).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const spawnOpts = spawnMock.mock.calls[0][0];
    for (const flag of [
      "serve",
      "--trust-workspace",
      "--disable-write",
      "--disable-shell",
      "--disable-request-user-input",
      "--no-session-log",
    ]) {
      expect(spawnOpts.args).toContain(flag);
    }
    expect(typeof spawnOpts.cwd).toBe("string");
    expect(spawnOpts.cwd).not.toBe(gatewayCwd);
    expect(fs.readdirSync(spawnOpts.cwd)).toEqual([]);
    // Live host invariant (1.5.1): child TMPDIR is the exact dedicated sibling
    // <writableDataDir>/muse-cli/tmp, overriding any parent TMPDIR.
    const expectedTmp = path.join(getWritableDataDir(), "muse-cli", "tmp");
    expect(spawnOpts.env.TMPDIR).toBe(expectedTmp);
    expect(path.dirname(spawnOpts.env.TMPDIR)).toBe(path.dirname(spawnOpts.cwd));
    expect(spawnOpts.env.TMPDIR).not.toBe(process.env.TMPDIR);
    expect(spawnOpts.env.TMPDIR.startsWith(spawnOpts.cwd + path.sep)).toBe(false);
    expect(spawnOpts.cwd.startsWith(spawnOpts.env.TMPDIR + path.sep)).toBe(false);
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
  });

  it("prepares workspace and sibling TMPDIR with disjoint roots and rejects overlapping TMPDIRs", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "muse-cli-layout-test-"));
    try {
      const { workspaceDir, tmpDir } = prepareMuseCliHostDirs(base);
      expect(workspaceDir.startsWith(base + path.sep)).toBe(true);
      expect(tmpDir.startsWith(base + path.sep)).toBe(true);
      expect(tmpDir).not.toBe(os.tmpdir());
      expect(fs.readdirSync(workspaceDir)).toEqual([]);
      expect(fs.statSync(tmpDir).isDirectory()).toBe(true);
      expect(() => assertMuseCliDirPlacement(workspaceDir, tmpDir)).not.toThrow();

      // Live failure on 1.5.1: TMPDIR === /tmp (ancestor of workspace) or
      // TMPDIR inside the workspace is refused by the host at startup.
      expect(() => assertMuseCliDirPlacement(workspaceDir, path.dirname(workspaceDir))).toThrow(/outside/i);
      expect(() => assertMuseCliDirPlacement(workspaceDir, os.tmpdir())).toThrow(/outside/i);
      expect(() => assertMuseCliDirPlacement(workspaceDir, path.join(workspaceDir, "tmp"))).toThrow(/outside/i);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("compares realpaths to reject a symlinked TMPDIR inside the workspace before creating a workspace", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "muse-cli-symlink-test-"));
    try {
      const hostRoot = path.join(base, "muse-cli");
      fs.mkdirSync(hostRoot, { recursive: true });
      const ws = fs.mkdtempSync(path.join(hostRoot, "workspace-"));
      const symlinkTmp = path.join(hostRoot, "tmp");
      fs.symlinkSync(ws, symlinkTmp, "dir");

      expect(() => assertMuseCliDirPlacement(ws, symlinkTmp)).toThrow(/outside/i);
      expect(() => prepareMuseCliHostDirs(base)).toThrow(/outside|symlink/i);
      // Assertion ran before mkdtemp: the only workspace-* left is the fixture.
      expect(fs.readdirSync(hostRoot).filter((n) => n.startsWith("workspace-"))).toEqual([path.basename(ws)]);

      // A symlinked DATA dir itself is fine: realpaths resolve to disjoint siblings.
      const realBase = path.join(base, "real-data");
      const linkBase = path.join(base, "link-data");
      fs.mkdirSync(realBase);
      fs.symlinkSync(realBase, linkBase, "dir");
      const ok = prepareMuseCliHostDirs(linkBase);
      expect(fs.realpathSync(ok.tmpDir)).toBe(path.join(fs.realpathSync(realBase), "muse-cli", "tmp"));
      expect(fs.realpathSync(ok.workspaceDir).startsWith(fs.realpathSync(realBase) + path.sep)).toBe(true);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("tightens a pre-existing tmp directory to 0700", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "muse-cli-chmod-test-"));
    try {
      const tmpDir = path.join(base, "muse-cli", "tmp");
      fs.mkdirSync(tmpDir, { recursive: true });
      fs.chmodSync(tmpDir, 0o755);
      prepareMuseCliHostDirs(base);
      expect(fs.statSync(tmpDir).mode & 0o777).toBe(0o700);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("sweeps dead/reused/ownerless-old workspaces while keeping a live process's workspace and young ownerless dirs", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "muse-cli-sweep-test-"));
    const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    try {
      await new Promise((resolve, reject) => {
        sleeper.once("spawn", resolve);
        sleeper.once("error", reject);
      });
      const exited = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
      const deadPid = await new Promise((resolve) => exited.once("exit", () => resolve(exited.pid)));

      const hostRoot = path.join(base, "muse-cli");
      fs.mkdirSync(hostRoot, { recursive: true });
      const hourAgo = new Date(Date.now() - 3600_000);
      const dayAgo = new Date(Date.now() - 25 * 3600_000);

      const writeOwner = (name, owner, mtime = new Date()) => {
        const dir = path.join(hostRoot, name);
        fs.mkdirSync(dir);
        if (owner) fs.writeFileSync(`${dir}.owner.json`, JSON.stringify(owner));
        fs.utimesSync(dir, mtime, mtime);
        return dir;
      };

      const readStartTicks = (pid) => {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
        return Number(stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[19]);
      };

      const live = writeOwner("workspace-live", { pid: sleeper.pid, startTicks: readStartTicks(sleeper.pid), hostname: os.hostname() }, hourAgo);
      // Wall clock jumped back to 2020 (NTP/HZ skew), but raw start ticks match:
      // tick-to-tick comparison must KEEP this live workspace.
      const clockSkewed = writeOwner("workspace-skewed", { pid: process.pid, startTicks: readStartTicks(process.pid), startedAtMs: 1_600_000_000_000, hostname: os.hostname() }, hourAgo);
      const unknownTicks = writeOwner("workspace-unknown-ticks", { pid: process.pid, hostname: os.hostname() }, hourAgo);
      // Explicit JSON null must NOT coerce to tick 0 (Number(null) === 0).
      const nullTicks = writeOwner("workspace-null-ticks", { pid: process.pid, startTicks: null, hostname: os.hostname() }, hourAgo);
      const dead = writeOwner("workspace-dead", { pid: deadPid, startTicks: 1, hostname: os.hostname() }, hourAgo);
      const reused = writeOwner("workspace-reused", { pid: process.pid, startTicks: readStartTicks(process.pid) + 100_000, hostname: os.hostname() }, hourAgo);
      const youngOwnerless = writeOwner("workspace-young", null);
      const oldOwnerless = writeOwner("workspace-old", null, dayAgo);
      const orphanSidecar = path.join(hostRoot, "workspace-orphan.owner.json");
      fs.writeFileSync(orphanSidecar, JSON.stringify({ pid: deadPid, startTicks: 1, hostname: os.hostname() }));
      const symlinkSidecar = path.join(hostRoot, "workspace-sym.owner.json");
      const oldTempSidecar = path.join(hostRoot, "workspace-old.owner.json.4242.111.tmp");
      const youngTempSidecar = path.join(hostRoot, "workspace-young.owner.json.4242.222.tmp");
      const symlinkTempSidecar = path.join(hostRoot, "workspace-sym.owner.json.4242.333.tmp");
      fs.writeFileSync(oldTempSidecar, "{}");
      fs.writeFileSync(youngTempSidecar, "{}");
      fs.utimesSync(oldTempSidecar, dayAgo, dayAgo);
      const other = path.join(hostRoot, "other-dir");
      fs.mkdirSync(other);
      const file = path.join(hostRoot, "workspace-notes.txt");
      fs.writeFileSync(file, "keep");
      fs.symlinkSync(file, symlinkSidecar);
      fs.symlinkSync(file, symlinkTempSidecar);

      sweepStaleMuseWorkspaces(hostRoot);

      expect(fs.existsSync(live)).toBe(true);
      expect(fs.existsSync(`${live}.owner.json`)).toBe(true);
      expect(fs.existsSync(clockSkewed)).toBe(true);
      expect(fs.existsSync(unknownTicks)).toBe(true);
      expect(fs.existsSync(nullTicks)).toBe(true);
      expect(fs.existsSync(oldTempSidecar)).toBe(false);
      expect(fs.existsSync(youngTempSidecar)).toBe(true);
      expect(fs.existsSync(symlinkTempSidecar)).toBe(true);
      expect(fs.existsSync(dead)).toBe(false);
      expect(fs.existsSync(`${dead}.owner.json`)).toBe(false);
      expect(fs.existsSync(reused)).toBe(false);
      expect(fs.existsSync(youngOwnerless)).toBe(true);
      expect(fs.existsSync(oldOwnerless)).toBe(false);
      expect(fs.existsSync(orphanSidecar)).toBe(false);
      expect(fs.existsSync(symlinkSidecar)).toBe(true);
      expect(fs.existsSync(other)).toBe(true);
      expect(fs.existsSync(file)).toBe(true);
    } finally {
      sleeper.kill("SIGTERM");
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("rejects a symlinked TMPDIR via lstat before chmodding its target", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "muse-cli-lstat-test-"));
    try {
      const hostRoot = path.join(base, "muse-cli");
      const victim = path.join(base, "victim");
      fs.mkdirSync(hostRoot, { recursive: true });
      fs.mkdirSync(victim);
      fs.chmodSync(victim, 0o755);
      fs.symlinkSync(victim, path.join(hostRoot, "tmp"), "dir");

      expect(() => prepareMuseCliHostDirs(base)).toThrow(/outside|symlink/i);
      expect(fs.statSync(victim).mode & 0o777).toBe(0o755);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("writes the ownership sidecar atomically with 0600 permissions and no leftover temp files", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "muse-cli-owner-test-"));
    try {
      const { hostRoot, workspaceDir } = prepareMuseCliHostDirs(base);
      const sidecar = `${workspaceDir}.owner.json`;
      const owner = JSON.parse(fs.readFileSync(sidecar, "utf8"));
      expect(owner.pid).toBe(process.pid);
      expect(Number.isFinite(owner.startTicks)).toBe(true);
      expect(owner.hostname).toBe(os.hostname());
      expect(fs.statSync(sidecar).mode & 0o777).toBe(0o600);
      expect(fs.readdirSync(hostRoot).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("invokes closeMuseCliHost from custom-server's shutdown handler even when backgroundTokenRefresh never loaded", async () => {
    const require = createRequire(import.meta.url);
    const customServerPath = path.join(fileURLToPath(new URL("../..", import.meta.url)), "custom-server.js");
    delete require.cache[customServerPath];
    const http = require("node:http");
    const origCreateServer = http.createServer;
    // Prevent custom-server from patching http.createServer for other tests.
    http.createServer = (...args) => origCreateServer(...args);
    try {
      const { createShutdownHandler } = require(customServerPath);
      const stopBackgroundRefresh = vi.fn();
      const closeMuseHost = vi.fn(async () => {});
      // backgroundTokenRefresh failed to import → no stopBackgroundRefresh set.
      const stop = createShutdownHandler({
        getStopBackgroundRefresh: () => null,
        closeMuseHost,
      });
      await stop();
      expect(stopBackgroundRefresh).not.toHaveBeenCalled();
      expect(closeMuseHost).toHaveBeenCalledTimes(1);

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const failingStop = createShutdownHandler({
          getStopBackgroundRefresh: () => () => {
            throw Object.assign(new Error("db close failed via http://alice:s3cr3t@db.internal"), { code: "ECONNREFUSED" });
          },
          closeMuseHost: async () => { throw new Error("host close leaked http://bob:topsecret@proxy.internal"); },
        });
        await expect(failingStop()).resolves.toBeUndefined();
        const logged = warn.mock.calls.map((args) => args.join(" ")).join("\n");
        expect(warn).toHaveBeenCalledTimes(2);
        expect(logged).toContain("[Shutdown]");
        expect(logged).toContain("ECONNREFUSED");
        expect(logged).not.toContain("s3cr3t");
        expect(logged).not.toContain("topsecret");
        expect(logged).not.toContain("db.internal");
      } finally {
        warn.mockRestore();
      }
    } finally {
      http.createServer = origCreateServer;
      delete require.cache[customServerPath];
    }
  });

  it("exposes readUsage() on the shared host without sending a model turn", async () => {
    const readUsage = vi.fn(async () => ({
      usage: { windows: [{ name: "weekly", remainingPercent: 80 }] },
    }));
    const { sendUserTurn } = mockSdkSession();
    spawnMock.mockResolvedValueOnce({
      startSession: vi.fn(async () => ({ sessionId: "s1", sendUserTurn })),
      listModels: listModelsMock,
      readUsage,
      close: closeMock,
    });

    const host = await ensureMuseCliHost();
    const result = await host.readUsage();

    expect(result.usage.windows[0].remainingPercent).toBe(80);
    expect(readUsage).toHaveBeenCalledTimes(1);
    expect(sendUserTurn).not.toHaveBeenCalled();
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("bounds a wedged model/list call by catalogTimeoutMs, closes the host, and falls back to static models", async () => {
    const previousTimeout = MUSE_CLI_CONFIG.catalogTimeoutMs;
    MUSE_CLI_CONFIG.catalogTimeoutMs = 25;
    try {
      const closeWedged = vi.fn(async () => {});
      spawnMock.mockResolvedValueOnce({
        startSession: vi.fn(),
        listModels: vi.fn(() => new Promise(() => {})),
        close: closeWedged,
      });

      const startedAt = Date.now();
      const timedOut = await resolveMuseCliModels();

      expect(Date.now() - startedAt).toBeLessThan(1000);
      expect(timedOut.models).toEqual([]);
      expect(timedOut.warning).toContain("timed out");
      expect(closeWedged).toHaveBeenCalledTimes(1);

      getProviderConnectionsMock.mockResolvedValue([{
        id: "conn-muse-cli",
        provider: "muse",
        isActive: true,
        providerSpecificData: { authMode: "muse-cli" },
      }]);
      const published = await buildModelsList(["llm"]);
      expect(published.some((m) => m.id === "muse/muse-spark-1.3")).toBe(true);

      // The wedged host was invalidated, so the next turn spawns a fresh host.
      mockSdkSession({ turn: makeTurn({ deltas: [{ itemId: "i", delta: "ok" }] }) });
      const result = await handleChatCore({
        body: { model: "muse/muse-spark-1.3", stream: true, messages: [{ role: "user", content: "hi" }] },
        modelInfo: { provider: "muse", model: "muse-spark-1.3" },
        credentials: CLI_CREDENTIALS(),
        connectionId: "conn-muse-cli",
        sourceFormatOverride: "openai",
        log: silentLog,
      });
      await result.response.text();
      expect(spawnMock).toHaveBeenCalledTimes(2);
    } finally {
      MUSE_CLI_CONFIG.catalogTimeoutMs = previousTimeout;
    }
  }, 1000);

  it("spawns muse serve with a curated env allow-list and no provider keys", async () => {
    const planted = "FAKE_PROVIDER_API_KEY_FOR_MUSE_CLI_TEST";
    process.env.FAKE_PROVIDER_API_KEY = planted;
    process.env.LC_TEST_MUSE = "C.UTF-8";
    try {
      mockSdkSession({ turn: makeTurn({ deltas: [{ itemId: "i", delta: "ok" }] }) });
      const res = await handleChatCore({
        body: { model: "muse/muse-spark-1.3", stream: true, messages: [{ role: "user", content: "hi" }] },
        modelInfo: { provider: "muse", model: "muse-spark-1.3" },
        credentials: CLI_CREDENTIALS(),
        connectionId: "conn-muse-cli",
        sourceFormatOverride: "openai",
        log: silentLog,
      });
      await res.response.text();

      const spawnOpts = spawnMock.mock.calls[0][0];
      expect(spawnOpts.env).toBeDefined();
      expect(spawnOpts.env.PATH).toBe(process.env.PATH);
      expect(spawnOpts.env.HOME).toBe(process.env.HOME);
      expect(spawnOpts.env.LC_TEST_MUSE).toBe("C.UTF-8");
      expect(spawnOpts.env).not.toHaveProperty("FAKE_PROVIDER_API_KEY");
      expect(JSON.stringify(spawnOpts.env)).not.toContain(planted);
    } finally {
      delete process.env.FAKE_PROVIDER_API_KEY;
      delete process.env.LC_TEST_MUSE;
    }
  });

  it("awaits/catches the delta pump when the turn times out and deltas reject after interrupt", async () => {
    const previousTimeout = MUSE_CLI_CONFIG.turnTimeoutMs;
    MUSE_CLI_CONFIG.turnTimeoutMs = 20;
    const unhandled = [];
    const onUnhandled = (reason) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      let rejectDeltas;
      const turn = {
        turnId: "turn-timeout",
        deltas: () => ({
          next: () => new Promise((_, reject) => { rejectDeltas = reject; }),
          [Symbol.asyncIterator]() { return this; },
        }),
        completed: new Promise(() => {}),
        interrupt: vi.fn(async () => {
          setTimeout(() => rejectDeltas?.(new Error("stream failed after interrupt")), 0);
          return {};
        }),
        cancel: vi.fn(async () => ({})),
      };
      mockSdkSession({ turn });

      const res = await handleChatCore({
        body: { model: "muse/muse-spark-1.3", stream: true, messages: [{ role: "user", content: "hi" }] },
        modelInfo: { provider: "muse", model: "muse-spark-1.3" },
        credentials: CLI_CREDENTIALS(),
        connectionId: "conn-muse-cli",
        sourceFormatOverride: "openai",
        log: silentLog,
      });
      const sse = await res.response.text();
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(turn.interrupt).toHaveBeenCalled();
      expect(sse).toContain("timed out");
      expect(unhandled).toEqual([]);
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
      MUSE_CLI_CONFIG.turnTimeoutMs = previousTimeout;
    }
  }, 2000);

  it("does not close the host or cool down when the caller aborts model listing", async () => {
    const close = vi.fn(async () => {});
    const listModels = vi.fn(() => new Promise(() => {}));
    spawnMock.mockResolvedValue({ startSession: vi.fn(), listModels, close });

    const controller = new AbortController();
    const pending = resolveMuseCliModels({ signal: controller.signal });
    controller.abort(new Error("caller aborted listing"));
    const aborted = await pending;

    expect(aborted.models).toEqual([]);
    expect(close).not.toHaveBeenCalled();

    // No failure cooldown was recorded: an immediate retry uses the same live host.
    listModels.mockResolvedValueOnce({ models: [{ modelId: "muse-spark-1.3", displayLabel: "Muse Spark 1.3" }] });
    const retry = await resolveMuseCliModels();
    expect(retry.models.map((m) => m.id)).toEqual(["muse-spark-1.3"]);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  });

  it("closes the evicted session when the session cache exceeds maxSessions", async () => {
    const previousMax = MUSE_CLI_CONFIG.maxSessions;
    MUSE_CLI_CONFIG.maxSessions = 1;
    try {
      const leaveA = vi.fn(async () => ({}));
      const leaveB = vi.fn(async () => ({}));
      const turn = makeTurn({ deltas: [{ itemId: "i", delta: "ok" }] });
      const startSession = vi.fn()
        .mockResolvedValueOnce({ sessionId: "sess-a", sendUserTurn: vi.fn(async () => turn), setModel: vi.fn(), leave: leaveA })
        .mockResolvedValueOnce({ sessionId: "sess-b", sendUserTurn: vi.fn(async () => turn), setModel: vi.fn(), leave: leaveB });
      spawnMock.mockResolvedValue({ startSession, listModels: listModelsMock, close: closeMock });

      const runFor = async (sessionId) => {
        const body = { model: "muse/muse-spark-1.3", stream: true, messages: [{ role: "user", content: "hi" }] };
        const res = await handleChatCore({
          body,
          modelInfo: { provider: "muse", model: "muse-spark-1.3" },
          credentials: CLI_CREDENTIALS(),
          clientRawRequest: { endpoint: "/v1/chat/completions", headers: { "x-session-id": sessionId }, body },
          connectionId: "conn-muse-cli",
          sourceFormatOverride: "openai",
          log: silentLog,
        });
        await res.response.text();
      };

      await runFor("conv-a");
      expect(leaveA).not.toHaveBeenCalled();
      await runFor("conv-b");

      expect(startSession).toHaveBeenCalledTimes(2);
      expect(leaveA).toHaveBeenCalledWith({ stop: true });
      expect(leaveB).not.toHaveBeenCalled();
    } finally {
      MUSE_CLI_CONFIG.maxSessions = previousMax;
    }
  });

  it("recognizes muse-cli only via providerSpecificData.authMode and keeps transport free of dead fields", () => {
    expect(isMuseCliConnection({ authType: "muse-cli", providerSpecificData: {} })).toBe(false);
    expect(isMuseCliConnection({ providerSpecificData: { authMode: "muse-cli" } })).toBe(true);
    expect(MUSE_CLI_TRANSPORT).toEqual({ format: "openai", baseUrl: "muse-cli://sdk" });
  });
});

describe("buildMuseCliChildEnv", () => {
  it("forwards TLS trust-root paths so muse serve can reach Muse behind a custom CA", () => {
    const env = buildMuseCliChildEnv({
      SSL_CERT_FILE: "/etc/custom/ca-bundle.crt",
      SSL_CERT_DIR: "/etc/custom/certs",
      NODE_EXTRA_CA_CERTS: "/etc/custom/extra.pem",
      OPENAI_API_KEY: "sk-not-forwarded",
    });
    expect(env).toEqual({
      SSL_CERT_FILE: "/etc/custom/ca-bundle.crt",
      SSL_CERT_DIR: "/etc/custom/certs",
      NODE_EXTRA_CA_CERTS: "/etc/custom/extra.pem",
    });
  });
});
