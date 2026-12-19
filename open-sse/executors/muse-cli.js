/**
 * MuseCliExecutor — runs text-only `muse/<model>` turns through Meta's official
 * `@muse-code/sdk` against a long-lived `muse serve` host over MSP.
 *
 * Purpose: let operators use their local Muse Code CLI sign-in without minting or
 * storing Meta API keys in 9router. Consumer: `MuseExecutor` for `muse` connections
 * whose `providerSpecificData.authMode` is `"muse-cli"`.
 * Contract: one OpenAI/Responses text request → one MSP turn → OpenAI chat SSE
 * (`responseFormat: "openai"`). Client tools are rejected with HTTP 400.
 * Tests: `tests/unit/muse-cli-provider.test.js`, `tests/unit/muse-cli-lazy-import.test.js`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BaseExecutor } from "./base.js";
import { HTTP_STATUS, MUSE_CLI_CONFIG } from "../config/runtimeConfig.js";
import { FORMATS } from "../translator/formats.js";
import { convertResponsesApiFormat } from "../translator/formats/responsesApi.js";
import { stripThinkingSuffix } from "../translator/concerns/thinkingUnified.js";
import { errorResponse } from "../utils/error.js";
import { formatSSE } from "../utils/streamHelpers.js";
import { SSE_DONE, SSE_HEADERS } from "../utils/sseConstants.js";
import {
  MUSE_CLI_BASE_URL,
  hasUnsupportedMuseCliTools,
  loadMuseSdk,
} from "../services/museCli.js";

const CLIENT_INFO = Object.freeze({ name: "ninerouter", version: "1.0.0" });
// Most restrictive posture that still serves text turns: empty non-repo workspace,
// no workspace writes, no shell, no interactive user-input prompts, memory-only
// sessions, and fail-closed approval mode with no approval handler registered.
const SERVE_ARGS = Object.freeze([
  "serve",
  "--trust-workspace",
  "--disable-write",
  "--disable-shell",
  "--disable-request-user-input",
  "--no-session-log",
]);
const SPAWN_CAPABILITIES = Object.freeze({ requestedCapabilities: [], userInputDialogs: false });
const APPROVAL_MODE = "denyUnmatched";
const WORKSPACE_PREFIX = "9router-muse-workspace-";
const ERROR_MESSAGE_MAX_CHARS = 1000;
const CHARS_PER_TOKEN_ESTIMATE = 4;
const EFFORT_ALIASES = Object.freeze({ off: "none", max: "ultra" });
const VALID_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "ultra"]);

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

export function isAnswerTextDelta(field) {
  return field === undefined || field === "text";
}

export function resolveMuseCliReasoningEffort(body) {
  const raw = body?.reasoning?.effort ?? body?.reasoning_effort;
  if (typeof raw !== "string") return undefined;
  const mapped = EFFORT_ALIASES[raw] || raw;
  return VALID_EFFORTS.has(mapped) ? mapped : undefined;
}

function extractMessageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && typeof part === "object" && (part.type === "text" || part.type === "input_text" || part.type === "output_text"))
    .map((part) => part.text || "")
    .join("");
}

// Fold a Chat Completions (or converted Responses) transcript into one MSP prompt.
export function buildMuseCliPrompt(body) {
  const normalized = body?.input && !body?.messages ? convertResponsesApiFormat(body) : body;
  const lines = [];
  for (const msg of normalized?.messages || []) {
    const text = extractMessageText(msg?.content).trim();
    if (!text) continue;
    const role = msg.role === "system" || msg.role === "developer"
      ? "System"
      : msg.role === "assistant"
        ? "Assistant"
        : "User";
    lines.push(`[${role}]\n${text}`);
  }
  return lines.join("\n\n");
}

function sessionKeyFor(credentials, providerSessionId) {
  const connection = credentials?.connectionId || credentials?.id || "default";
  return `${connection}:${providerSessionId || "default"}`;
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

function isHostDeath(error) {
  return error?.name === "MuseHostDiedError" || error?.name === "MuseSessionDiscardedError";
}

function describeMuseCliError(error) {
  const raw = error?.message || String(error);
  const clean = raw.replace(/\s+/g, " ").trim().slice(0, ERROR_MESSAGE_MAX_CHARS);
  return `muse-cli: ${clean || "Muse Code CLI host failed"}`;
}

function mapTurnUsage(usage, prompt, text) {
  const hasReported = usage && ((usage.inputTokens ?? 0) > 0 || (usage.outputTokens ?? 0) > 0);
  const promptTokens = hasReported ? (usage.inputTokens ?? 0) : Math.ceil(prompt.length / CHARS_PER_TOKEN_ESTIMATE);
  const completionTokens = hasReported ? (usage.outputTokens ?? 0) : Math.ceil(text.length / CHARS_PER_TOKEN_ESTIMATE);
  const cachedTokens = usage?.cacheReadTokens ?? usage?.cachedTokens ?? 0;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    ...(cachedTokens > 0 ? { prompt_tokens_details: { cached_tokens: cachedTokens } } : {}),
    ...(hasReported ? {} : { estimated: true }),
  };
}

function mapFinishReason(params) {
  return params?.finishReason === "length" ? "length" : "stop";
}

function pickFinalAnswerText(session, itemId, streamedText) {
  if (!itemId) return streamedText;
  const item = session?.fold?.items?.get?.(itemId);
  if (item?.kind === "agentMessage" && typeof item.text === "string" && item.text.length >= streamedText.length) {
    return item.text;
  }
  return streamedText;
}

// One `muse serve` host per 9router process, reusing sessions by conversation key
// and serializing turns per session (concurrent same-session turns hang the host).
class MuseCliHost {
  constructor(client, workspaceRoot) {
    this.client = client;
    this.workspaceRoot = workspaceRoot;
    this.sessions = new Map();
    this.dead = false;
    this.onInvalidate = null;
  }

  invalidate() {
    this.dead = true;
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
    this.sessions.delete(key);
    const session = await this.client.startSession({
      workspaceRoot: this.workspaceRoot,
      ...(modelId ? { modelId } : {}),
      approvalMode: APPROVAL_MODE,
    });
    const entry = new MuseCliSessionEntry(session, modelId);
    while (this.sessions.size >= MUSE_CLI_CONFIG.maxSessions) {
      this.sessions.delete(this.sessions.keys().next().value);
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

class MuseCliSessionEntry {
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

async function spawnSharedHost() {
  const { MuseClient } = await loadMuseSdk();
  const workspaceRoot = ensureWorkspaceDir();
  const client = await MuseClient.spawn({
    ...(MUSE_CLI_CONFIG.binary ? { museBin: MUSE_CLI_CONFIG.binary } : {}),
    args: [...SERVE_ARGS],
    cwd: workspaceRoot,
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

function ensureSharedHost() {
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
export async function resetMuseCliStateForTests() {
  const pending = sharedHostPromise;
  sharedHost = null;
  sharedHostPromise = null;
  if (pending) {
    const host = await pending.catch(() => null);
    await host?.close();
  }
  removeWorkspaceDir();
}

function createChunkWriter(controller, model) {
  const encoder = new TextEncoder();
  const responseId = `chatcmpl-muse-${Date.now().toString(36)}`;
  const created = Math.floor(Date.now() / 1000);
  const send = (payload) => controller.enqueue(
    encoder.encode(typeof payload === "string" ? payload : formatSSE(payload, FORMATS.OPENAI))
  );
  const chunk = (delta, finishReason = null, usage = undefined) => send({
    id: responseId,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  });
  const error = (message) => send(formatSSE({
    error: { message, type: "server_error", code: "muse_cli_error", status: HTTP_STATUS.BAD_GATEWAY },
  }, FORMATS.OPENAI) + SSE_DONE);
  return { send, chunk, error };
}

async function pumpTurnDeltas(turn, isStopped, onText) {
  for await (const delta of turn.deltas()) {
    if (isStopped()) break;
    if (!delta?.delta || !isAnswerTextDelta(delta.field)) continue;
    onText(delta.itemId, delta.delta);
  }
}

async function awaitTurnWithTimeout(turn, interrupt) {
  let timer = null;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        interrupt();
        reject(new Error(`turn timed out after ${MUSE_CLI_CONFIG.turnTimeoutMs} ms`));
      }, MUSE_CLI_CONFIG.turnTimeoutMs);
      timer.unref?.();
    });
    return await Promise.race([turn.completed, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function createTurnStream({ turn, session, model, prompt, signal, release, onHostDeath }) {
  let closed = false;
  let onAbort = null;
  const interrupt = () => {
    const stop = turn.interrupt?.() ?? turn.cancel?.();
    stop?.catch?.(() => {});
  };
  const detachAbort = () => {
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  };

  return new ReadableStream({
    async start(controller) {
      const writer = createChunkWriter(controller, model);
      const send = (payload) => { if (!closed) writer.send(payload); };
      const sendChunk = (delta, finishReason = null, usage = undefined) => {
        if (!closed) writer.chunk(delta, finishReason, usage);
      };
      let streamedText = "";
      let roleSent = false;
      let lastAnswerItemId = null;
      const emitText = (text) => {
        if (!roleSent) {
          sendChunk({ role: "assistant", content: "" });
          roleSent = true;
        }
        sendChunk({ content: text });
      };

      onAbort = interrupt;
      if (signal) {
        if (signal.aborted) interrupt();
        else signal.addEventListener("abort", onAbort, { once: true });
      }

      try {
        const pump = pumpTurnDeltas(turn, () => closed || signal?.aborted, (itemId, text) => {
          lastAnswerItemId = itemId || lastAnswerItemId;
          streamedText += text;
          emitText(text);
        });
        const outcome = await awaitTurnWithTimeout(turn, interrupt);
        if (closed || signal?.aborted) {
          await pump.catch(() => {});
          return;
        }
        await pump;

        if (outcome?.kind !== "completed" || outcome.params?.terminal === "failed") {
          const reason = outcome?.params?.error?.message || outcome?.params?.reason || `turn ${outcome?.kind || "failed"}`;
          if (!closed) writer.error(`muse-cli: ${reason}`);
          return;
        }

        const finalText = pickFinalAnswerText(session, lastAnswerItemId, streamedText);
        if (finalText.length > streamedText.length && finalText.startsWith(streamedText)) {
          emitText(finalText.slice(streamedText.length));
          streamedText = finalText;
        }
        if (!roleSent) sendChunk({ role: "assistant", content: "" });
        sendChunk({}, mapFinishReason(outcome.params), mapTurnUsage(outcome.params?.usage, prompt, streamedText));
        send(SSE_DONE);
      } catch (error) {
        if (!closed && !signal?.aborted) {
          if (isHostDeath(error)) onHostDeath();
          if (!closed) writer.error(describeMuseCliError(error));
        }
      } finally {
        closed = true;
        detachAbort();
        release();
        try { controller.close(); } catch { /* consumer already cancelled */ }
      }
    },
    cancel() {
      closed = true;
      interrupt();
      detachAbort();
      release();
    },
  });
}

export class MuseCliExecutor extends BaseExecutor {
  constructor() {
    super("muse", { id: "muse", baseUrl: MUSE_CLI_BASE_URL });
  }

  buildUrl() {
    return MUSE_CLI_BASE_URL;
  }

  buildHeaders() {
    return {};
  }

  errorResult(status, message, body) {
    return {
      response: errorResponse(status, message),
      url: MUSE_CLI_BASE_URL,
      headers: {},
      transformedBody: { model: body?.model },
      responseFormat: FORMATS.OPENAI,
    };
  }

  async execute({ model, body, signal, log, credentials, providerSessionId }) {
    if (hasUnsupportedMuseCliTools(body)) {
      return this.errorResult(HTTP_STATUS.BAD_REQUEST, "tools not supported by muse-cli yet", body);
    }
    const prompt = buildMuseCliPrompt(body);
    if (!prompt) {
      return this.errorResult(HTTP_STATUS.BAD_REQUEST, "muse-cli requires a non-empty text prompt", body);
    }

    const upstreamModel = stripThinkingSuffix(model);
    const reasoningEffort = resolveMuseCliReasoningEffort(body);
    let host;
    let entry;
    try {
      host = await ensureSharedHost();
      entry = await host.getSession(sessionKeyFor(credentials, providerSessionId), upstreamModel);
    } catch (error) {
      throwIfAborted(signal);
      log?.warn?.("MUSE_CLI", describeMuseCliError(error));
      return this.errorResult(HTTP_STATUS.BAD_GATEWAY, describeMuseCliError(error), body);
    }

    const release = await entry.acquire(signal);
    let turn;
    try {
      turn = await entry.session.sendUserTurn({
        input: [{ type: "text", text: prompt }],
        ...(reasoningEffort ? { reasoningEffort } : {}),
      });
    } catch (error) {
      release();
      if (isHostDeath(error)) host.invalidate();
      throwIfAborted(signal);
      log?.warn?.("MUSE_CLI", describeMuseCliError(error));
      return this.errorResult(HTTP_STATUS.BAD_GATEWAY, describeMuseCliError(error), body);
    }

    log?.info?.("MUSE_CLI", `turn started model=${upstreamModel}`);
    const sseStream = createTurnStream({
      turn,
      session: entry.session,
      model: upstreamModel,
      prompt,
      signal,
      release,
      onHostDeath: () => host.invalidate(),
    });
    return {
      response: new Response(sseStream, { status: 200, headers: { ...SSE_HEADERS } }),
      url: MUSE_CLI_BASE_URL,
      headers: {},
      transformedBody: { model: upstreamModel, promptChars: prompt.length },
      responseFormat: FORMATS.OPENAI,
    };
  }
}

export default MuseCliExecutor;
