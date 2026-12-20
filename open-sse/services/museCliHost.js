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
import { getWritableDataDir } from "../utils/writableDataDir.js";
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
const HOST_DIR_NAME = "muse-cli";
const WORKSPACE_PREFIX = "workspace-";
const CHILD_TMP_DIR_NAME = "tmp";
const PRIVATE_DIR_MODE = 0o700;
const OWNER_SIDECAR_SUFFIX = ".owner.json";
const STALE_OWNERLESS_WORKSPACE_AGE_MS = 24 * 60 * 60 * 1000;
const STALE_OWNER_TMP_AGE_MS = 60 * 60 * 1000;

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
let sharedHostDirs = null;
let exitHookRegistered = false;

function registerExitCleanup() {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  // Synchronous best-effort cleanup on exit (async client.close() cannot run
  // during "exit"). Graceful SIGINT/SIGTERM host shutdown is wired through
  // custom-server.js → closeMuseCliHost() without altering signal semantics.
  process.once("exit", () => removeWorkspaceDir());
}

export function isPathInsideOrEqual(candidate, root) {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

// Resolve symlinks through the deepest existing ancestor so a symlinked data
// dir (or a symlinked tmp/ pointing into workspace-*) is compared by realpath,
// even before the candidate workspace directory has been created.
function canonicalizePath(target) {
  const segments = [];
  let current = path.resolve(target);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    segments.unshift(path.basename(current));
    current = parent;
  }
  const base = fs.existsSync(current) ? fs.realpathSync(current) : current;
  return path.join(base, ...segments);
}

// Muse Code 1.5.1 refuses to start when TMPDIR's process-lifetime tool-output
// root (<TMPDIR>/tbh-process-lifetime-memory-*) lands "inside the configured
// workspace or repository" (e.g. workspace=/tmp/ws-* with TMPDIR=/tmp exits 1).
// The child TMPDIR must be a dedicated sibling directory: disjoint from the
// workspace in both directions and never os.tmpdir() itself.
export function assertMuseCliDirPlacement(workspaceDir, tmpDir) {
  const realWorkspace = canonicalizePath(workspaceDir);
  const realTmp = canonicalizePath(tmpDir);
  const realOsTmp = canonicalizePath(os.tmpdir());
  const expectedRealTmp = path.join(path.dirname(realWorkspace), CHILD_TMP_DIR_NAME);
  if (
    !path.isAbsolute(workspaceDir)
    || !path.isAbsolute(tmpDir)
    || realTmp !== expectedRealTmp
    || realTmp === realOsTmp
    || isPathInsideOrEqual(realTmp, realWorkspace)
    || isPathInsideOrEqual(realWorkspace, realTmp)
  ) {
    throw new Error(
      `muse-cli TMPDIR (${tmpDir}) must be an absolute dedicated directory outside the workspace (${workspaceDir}) and not ${os.tmpdir()}`,
    );
  }
}

function workspaceOwnerPath(workspaceDir) {
  return `${workspaceDir}${OWNER_SIDECAR_SUFFIX}`;
}

// Sidecar ownership record keeps the workspace directory itself empty. Written
// atomically (same-dir temp file + rename, mode 0600) so a crash mid-write never
// leaves a truncated owner record that a later sweep could misread.
function writeWorkspaceOwner(workspaceDir) {
  const startTicks = readLinuxProcessStartTicks(process.pid);
  const owner = {
    pid: process.pid,
    // Omit startTicks entirely when unknown — never serialize null, which would
    // coerce to tick 0 under Number(null).
    ...(startTicks !== null ? { startTicks } : {}),
    hostname: os.hostname(),
  };
  const target = workspaceOwnerPath(workspaceDir);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(owner), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, target);
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return error?.code === "EPERM";
  }
}

// Raw /proc/<pid>/stat field 22 (starttime in kernel clock ticks). Comparing
// ticks to ticks needs no USER_HZ or /proc/stat btime conversion and is immune
// to wall-clock steps (NTP, suspend/resume, manual clock changes).
function readLinuxProcessStartTicks(pid) {
  if (process.platform !== "linux") return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen < 0) return null;
    // After comm's closing paren: index 0 is state (field 3), index 19 is starttime (field 22).
    const startTicks = Number(stat.slice(closeParen + 1).trim().split(/\s+/)[19]);
    return Number.isFinite(startTicks) && startTicks >= 0 ? startTicks : null;
  } catch {
    return null;
  }
}

function readWorkspaceOwner(ownerPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(ownerPath, "utf8"));
    return Number.isInteger(Number(parsed?.pid)) && Number(parsed.pid) > 0 ? parsed : null;
  } catch {
    return null;
  }
}

// A workspace is reclaimed only when its local owner pid is dead (ESRCH), or
// the pid was reused (different raw start ticks on Linux), or it has no valid
// owner record and is older than 24 h. When ticks are unknown (non-Linux, an
// older sidecar without startTicks, or unreadable /proc), err toward KEEP for
// a live pid. Workspaces owned by a live pid (including EPERM) or another
// hostname are never touched.
function isReclaimableWorkspace(dir, now, maxOwnerlessAgeMs) {
  const owner = readWorkspaceOwner(workspaceOwnerPath(dir));
  if (!owner) return now - fs.statSync(dir).mtimeMs > maxOwnerlessAgeMs;
  if (owner.hostname && owner.hostname !== os.hostname()) return false;
  const pid = Number(owner.pid);
  if (!isPidAlive(pid)) return true;
  const actualTicks = readLinuxProcessStartTicks(pid);
  // Only an explicit finite number counts as known: Number(null) === 0 and
  // Number(undefined) === NaN must both fall back to KEEP for a live pid.
  const recordedTicks = typeof owner.startTicks === "number" && Number.isFinite(owner.startTicks) && owner.startTicks >= 0
    ? owner.startTicks
    : null;
  return recordedTicks !== null && actualTicks !== null && actualTicks !== recordedTicks;
}

// Remove workspace-* directories whose owner is provably gone (dead/reused pid,
// or ownerless and older than 24 h), orphaned workspace-*.owner.json regular
// files whose directory is already gone, and stale workspace-*.owner.json.*.tmp
// regular files older than 1 h (a crashed atomic write). Live processes'
// workspaces, remote-host workspaces, young temp files, symlinks, other files,
// and tmp/ are never removed.
export function sweepStaleMuseWorkspaces(hostRoot, { now = Date.now(), maxOwnerlessAgeMs = STALE_OWNERLESS_WORKSPACE_AGE_MS } = {}) {
  let entries;
  try {
    entries = fs.readdirSync(hostRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.startsWith(WORKSPACE_PREFIX)) {
      const filePath = path.join(hostRoot, entry.name);
      try {
        if (entry.name.endsWith(OWNER_SIDECAR_SUFFIX)) {
          const workspaceName = entry.name.slice(0, -OWNER_SIDECAR_SUFFIX.length);
          if (!fs.existsSync(path.join(hostRoot, workspaceName))) {
            fs.rmSync(filePath, { force: true });
          }
        } else if (entry.name.endsWith(".tmp") && entry.name.includes(`${OWNER_SIDECAR_SUFFIX}.`)) {
          if (now - fs.statSync(filePath).mtimeMs > STALE_OWNER_TMP_AGE_MS) {
            fs.rmSync(filePath, { force: true });
          }
        }
      } catch {
        // Best-effort orphan sidecar/temp cleanup.
      }
      continue;
    }
    if (!entry.isDirectory() || !entry.name.startsWith(WORKSPACE_PREFIX)) continue;
    const dir = path.join(hostRoot, entry.name);
    if (dir === sharedHostDirs?.workspaceDir) continue;
    try {
      if (isReclaimableWorkspace(dir, now, maxOwnerlessAgeMs)) {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(workspaceOwnerPath(dir), { force: true });
      }
    } catch {
      // Best-effort sweep; a racing owner or permissions issue leaves it for later.
    }
  }
}

// Place the empty non-repo workspace and the child's TMPDIR as disjoint
// siblings under <DATA_DIR|~/.9router>/muse-cli/ (writableDataDir falls back
// safely if DATA_DIR is root-owned). lstat rejects a symlinked tmp/ and the
// placement assertion runs before chmod or mkdtemp, so a rejected layout never
// chmods a symlink target or leaves a stray workspace-* behind.
export function prepareMuseCliHostDirs(baseDir = getWritableDataDir()) {
  const hostRoot = path.join(baseDir, HOST_DIR_NAME);
  fs.mkdirSync(hostRoot, { recursive: true, mode: PRIVATE_DIR_MODE });
  sweepStaleMuseWorkspaces(hostRoot);
  const tmpDir = path.join(hostRoot, CHILD_TMP_DIR_NAME);
  if (fs.existsSync(tmpDir)) {
    const stat = fs.lstatSync(tmpDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`muse-cli TMPDIR (${tmpDir}) must be a real directory, not a symlink or file`);
    }
  } else {
    fs.mkdirSync(tmpDir, { recursive: true, mode: PRIVATE_DIR_MODE });
  }
  assertMuseCliDirPlacement(path.join(hostRoot, `${WORKSPACE_PREFIX}candidate`), tmpDir);
  fs.chmodSync(tmpDir, PRIVATE_DIR_MODE);
  const workspaceDir = fs.mkdtempSync(path.join(hostRoot, WORKSPACE_PREFIX));
  try {
    writeWorkspaceOwner(workspaceDir);
    assertMuseCliDirPlacement(workspaceDir, tmpDir);
  } catch (error) {
    removeWorkspaceDir(workspaceDir);
    throw error;
  }
  return { hostRoot, workspaceDir, tmpDir };
}

function ensureHostDirs() {
  if (!sharedHostDirs) sharedHostDirs = prepareMuseCliHostDirs();
  return sharedHostDirs;
}

function removeWorkspaceDir(dir = sharedHostDirs?.workspaceDir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(workspaceOwnerPath(dir), { force: true });
  } catch {
    // Best-effort cleanup of an empty workspace directory. The sibling tmpDir
    // is kept for reuse by the next host spawn.
  }
  if (sharedHostDirs?.workspaceDir === dir) sharedHostDirs = null;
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

  /** Read the host's last-observed subscription usage (`usage/read`, never a turn). */
  async readUsage() {
    try {
      return await this.client.readUsage();
    } catch (error) {
      if (error?.name === "MuseHostDiedError") this.invalidate();
      throw error;
    }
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
  const dirs = ensureHostDirs();
  const client = await MuseClient.spawn({
    ...(MUSE_CLI_CONFIG.binary ? { museBin: MUSE_CLI_CONFIG.binary } : {}),
    // "serve" is required: without the subcommand `muse` starts the interactive
    // TUI, which exits 0 (cleanShutdown) on piped stdio before initialize.
    args: [...MUSE_CLI_SERVE_ARGS],
    cwd: dirs.workspaceDir,
    env: {
      ...buildMuseCliChildEnv(),
      TMPDIR: dirs.tmpDir,
      TEMP: dirs.tmpDir,
      TMP: dirs.tmpDir,
    },
    clientInfo: { ...CLIENT_INFO },
    capabilities: { ...SPAWN_CAPABILITIES },
    shutdownTimeoutMs: MUSE_CLI_CONFIG.shutdownTimeoutMs,
    signal: AbortSignal.timeout(MUSE_CLI_CONFIG.startupTimeoutMs),
  });
  const host = new MuseCliHost(client, dirs.workspaceDir);
  host.onInvalidate = (deadHost) => {
    if (sharedHost === deadHost) {
      sharedHost = null;
      sharedHostPromise = null;
    }
    removeWorkspaceDir(deadHost.workspaceRoot);
  };
  client.closed?.then?.(() => host.invalidate());
  registerExitCleanup();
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

/** Read subscription usage (`usage/read`) from the shared host without a model turn. */
export async function readMuseCliUsage() {
  const host = await ensureMuseCliHost();
  return host.readUsage();
}

/** Best-effort shutdown of the shared host (closes stdin so `muse serve` exits cleanly). */
export async function closeMuseCliHost() {
  const pending = sharedHostPromise;
  if (!pending) return;
  const host = await pending.catch(() => null);
  await host?.close();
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
