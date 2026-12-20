/**
 * Shared `muse serve` host lifecycle for the `muse` provider's `muse-cli` mode.
 * Purpose: one restrictive MSP host per 9router process, shared by turns and
 * `model/list` probes so neither spawns duplicate ~515 MB CLI processes.
 * Consumer: `open-sse/executors/muse-cli.js` and `open-sse/services/museCliModels.js`.
 * Tests: `tests/unit/muse-cli-provider.test.js`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MUSE_CLI_CONFIG } from "../config/runtimeConfig.js";
import { loadMuseSdk } from "./museCli.js";

const CLIENT_INFO = Object.freeze({ name: "ninerouter", version: "1.0.0" });
// Most restrictive posture that still serves text turns: empty non-repo workspace,
// no workspace writes, no shell, no interactive user-input prompts, memory-only
// sessions, and fail-closed approval mode with no approval handler registered.
export const MUSE_CLI_SERVE_ARGS = Object.freeze([
  "serve",
  "--trust-workspace",
  "--disable-write",
  "--disable-shell",
  "--disable-request-user-input",
  "--no-session-log",
]);
// The SDK automatically adds `sessionMcp` to requestedCapabilities in
// MuseClient.spawn; 9router configures no MCP servers on `muse-cli` sessions.
const SPAWN_CAPABILITIES = Object.freeze({ requestedCapabilities: [], userInputDialogs: false });
const APPROVAL_MODE = "denyUnmatched";
const WORKSPACE_PREFIX = "9router-muse-workspace-";

// Exact env vars forwarded to `muse serve` (SDK `env` REPLACES the child env).
// Covers binary lookup, locale, temp dir, TLS trust-root paths, and the CLI's own sign-in/config dirs
// (HOME + XDG_*; MUSE_HOME if set) plus standard proxy vars, while keeping every
// 9router provider key/token out of the child process.
// doubt=1: Muse Code CLI 1.5.1's public SDK names no MUSE_* env override; HOME
// and XDG_* are the documented OS config/data roots, and MUSE_HOME is forwarded
// only as an optional path override (never MUSE_* keys/tokens).
// Falsifier: `muse serve` fails to find its stored login under a scrubbed env
// while succeeding with the full parent env on the same HOME/XDG dirs.
const MUSE_CLI_ENV_ALLOWLIST = Object.freeze([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "MUSE_HOME",
  // TLS trust roots: paths only, needed where the system store is not at
  // /etc/ssl/certs (minimal containers, corporate MITM proxies).
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "all_proxy",
  "no_proxy",
]);
const MUSE_CLI_ENV_PREFIXES = Object.freeze(["LC_", "XDG_"]);

// SDK `env` REPLACES the child environment: forward only allow-listed
// system/locale/XDG/CLI-config vars, never 9router provider keys or tokens.
export function buildMuseCliChildEnv(sourceEnv = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (typeof value !== "string") continue;
    if (MUSE_CLI_ENV_ALLOWLIST.includes(key) || MUSE_CLI_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      env[key] = value;
    }
  }
  return env;
}

let sharedHost = null;
let sharedHostPromise = null;
let sharedWorkspaceDir = null;

function ensureWorkspaceDir() {
  if (!sharedWorkspaceDir) {
    sharedWorkspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), WORKSPACE_PREFIX));
  }
  return sharedWorkspaceDir;
}

function removeWorkspaceDir(dir = sharedWorkspaceDir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup of an empty temp directory.
  }
  if (sharedWorkspaceDir === dir) sharedWorkspaceDir = null;
}

// Release the host-side session (`session/leave`) so evicted/discarded sessions
// never leak loaded transcripts or background work on the shared host.
export function closeMuseCliSession(session) {
  try {
    const pending = session?.leave?.({ stop: true });
    pending?.catch?.(() => {});
  } catch {
    // A dead host already dropped its sessions.
  }
}

// One `muse serve` host per 9router process, reusing sessions by conversation key
// and serializing turns per session (concurrent same-session turns hang the host).
export class MuseCliHost {
  constructor(client, workspaceRoot) {
    this.client = client;
    this.workspaceRoot = workspaceRoot;
    this.sessions = new Map();
    this.dead = false;
    this.onInvalidate = null;
  }

  invalidate() {
    if (this.dead) return;
    this.dead = true;
    for (const entry of this.sessions.values()) closeMuseCliSession(entry.session);
    this.sessions.clear();
    // Only clear the shared slot if it still points at THIS host (not a respawn).
    if (this.onInvalidate) this.onInvalidate(this);
  }

  async getSession(key, modelId) {
    const cached = this.sessions.get(key);
    if (cached && !cached.session.fold?.ephemeralSessionDiscarded) {
      if (cached.modelId !== modelId && modelId) {
        await cached.session.setModel({ modelId });
        cached.modelId = modelId;
      }
      return cached;
    }
    if (cached) {
      this.sessions.delete(key);
      closeMuseCliSession(cached.session);
    }
    const session = await this.client.startSession({
      workspaceRoot: this.workspaceRoot,
      ...(modelId ? { modelId } : {}),
      approvalMode: APPROVAL_MODE,
    });
    const entry = new MuseCliSessionEntry(session, modelId);
    while (this.sessions.size >= MUSE_CLI_CONFIG.maxSessions) {
      const oldestKey = this.sessions.keys().next().value;
      const evicted = this.sessions.get(oldestKey);
      this.sessions.delete(oldestKey);
      closeMuseCliSession(evicted?.session);
    }
    this.sessions.set(key, entry);
    return entry;
  }

  async close() {
    this.invalidate();
    try {
      await this.client.close?.();
    } catch {
      // Shutdown is best-effort; the SDK escalates stdin EOF → SIGTERM → SIGKILL.
    }
  }
}

export class MuseCliSessionEntry {
  constructor(session, modelId) {
    this.session = session;
    this.modelId = modelId;
    this.tail = Promise.resolve();
  }

  async acquire(signal) {
    let releaseNext;
    const next = new Promise((resolve) => { releaseNext = resolve; });
    const previous = this.tail;
    this.tail = previous.then(() => next);
    if (signal?.aborted) {
      releaseNext();
      throwIfAborted(signal);
    }
    if (signal) {
      await new Promise((resolve, reject) => {
        const onAbort = () => reject(createAbortError());
        signal.addEventListener("abort", onAbort, { once: true });
        previous.then(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        }, reject);
      }).catch((err) => {
        releaseNext();
        throw err;
      });
    } else {
      await previous;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseNext();
    };
  }
}

function createAbortError() {
  return Object.assign(new Error("Request aborted"), { name: "AbortError" });
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error && signal.reason.name === "AbortError"
    ? signal.reason
    : createAbortError();
}

async function spawnSharedHost() {
  const { MuseClient } = await loadMuseSdk();
  const workspaceRoot = ensureWorkspaceDir();
  const client = await MuseClient.spawn({
    ...(MUSE_CLI_CONFIG.binary ? { museBin: MUSE_CLI_CONFIG.binary } : {}),
    args: [...MUSE_CLI_SERVE_ARGS],
    cwd: workspaceRoot,
    env: buildMuseCliChildEnv(),
    clientInfo: { ...CLIENT_INFO },
    capabilities: { ...SPAWN_CAPABILITIES },
    shutdownTimeoutMs: MUSE_CLI_CONFIG.shutdownTimeoutMs,
    signal: AbortSignal.timeout(MUSE_CLI_CONFIG.startupTimeoutMs),
  });
  const host = new MuseCliHost(client, workspaceRoot);
  host.onInvalidate = (deadHost) => {
    if (sharedHost === deadHost) {
      sharedHost = null;
      sharedHostPromise = null;
    }
    removeWorkspaceDir(deadHost.workspaceRoot);
  };
  client.closed?.then?.(() => host.invalidate());
  return host;
}

export function ensureMuseCliHost() {
  if (sharedHost && !sharedHost.dead) return Promise.resolve(sharedHost);
  if (!sharedHostPromise) {
    sharedHostPromise = spawnSharedHost().then((host) => {
      sharedHost = host;
      return host;
    }).catch((error) => {
      sharedHostPromise = null;
      removeWorkspaceDir();
      throw error;
    });
  }
  return sharedHostPromise;
}

/** Test-only reset: closes any spawned host and removes the temp workspace. */
export async function resetMuseCliHostForTests() {
  const pending = sharedHostPromise;
  sharedHost = null;
  sharedHostPromise = null;
  if (pending) {
    const host = await pending.catch(() => null);
    await host?.close();
  }
  removeWorkspaceDir();
}
