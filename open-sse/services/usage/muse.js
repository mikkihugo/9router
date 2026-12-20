/**
 * Muse (Meta Model API) subscription usage — spawns `muse usage --json`.
 *
 * Data source (verified 2026-12-20):
 *   `@muse-code/sdk` (1.5.1) only exposes `client.readUsage()` over local MSP
 *   (`usage/read`), which returns the host's last-observed cache rather than a
 *   fresh reading, and documents no HTTP allowance endpoint. `muse usage --json`
 *   queries the signed-in CLI's mint allowance without a model turn and emits:
 *   { schemaVersion: 1, allowance: { tier, window: { usedPercent, resetsAtMs },
 *     weekly: { usedPercent, resetsAtMs }, asOfMs, source }, reason, hint }
 *
 * Security: the child inherits only `buildMuseCliChildEnv()` (never 9router
 * provider keys), and failures are logged/returned by category only.
 */

import { spawn } from "node:child_process";
import { MUSE_CLI_CONFIG } from "../../config/runtimeConfig.js";
import { buildMuseCliChildEnv } from "../museCliHost.js";
import { FAILURE_COOLDOWN_MS } from "../museModels.js";
import { describeFailure } from "../../utils/describeFailure.js";
import { parseResetTime, toFiniteNumber } from "./shared.js";

export const MUSE_USAGE_TIMEOUT_MS = 15 * 1000;
export const MUSE_USAGE_CACHE_TTL_MS = 60 * 1000;
export const SUPPORTED_MUSE_USAGE_SCHEMA_VERSION = 1;

const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_STATUS_DETAIL_LENGTH = 120;
const MAX_CACHE_ENTRIES = 8;

// Keyed by the configured CLI binary path; bounded so connection churn cannot grow it.
const usageCache = new Map();

export function clearMuseUsageCache() {
  usageCache.clear();
}

function rememberUsage(key, result, ttlMs) {
  usageCache.delete(key);
  usageCache.set(key, { result, expiresAt: Date.now() + ttlMs });
  while (usageCache.size > MAX_CACHE_ENTRIES) {
    usageCache.delete(usageCache.keys().next().value);
  }
}

function cleanStatusDetail(value) {
  if (typeof value !== "string") return "";
  // Strip control chars/newlines so a status string cannot forge log or UI lines.
  return value.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, MAX_STATUS_DETAIL_LENGTH);
}

function percentQuota(window) {
  if (!window || typeof window !== "object") return null;
  const rawUsed = toFiniteNumber(window.usedPercent, NaN);
  if (!Number.isFinite(rawUsed)) return null;
  const used = Math.max(0, Math.min(100, rawUsed));
  return {
    used,
    total: 100,
    remainingPercentage: Math.max(0, 100 - used),
    resetAt: parseResetTime(window.resetsAtMs),
  };
}

/**
 * Parse and validate the single JSON object emitted by `muse usage --json`.
 * Throws SyntaxError when stdout has no parseable JSON object line.
 */
export function parseMuseUsageOutput(stdout) {
  const lines = String(stdout || "").split(/\r?\n/);
  let payload = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed;
        break;
      }
    } catch {
      // Keep scanning other lines; if none parses we throw SyntaxError below.
    }
  }
  if (!payload) {
    throw new SyntaxError("muse usage produced no JSON object line");
  }

  if (payload.schemaVersion !== SUPPORTED_MUSE_USAGE_SCHEMA_VERSION) {
    // Log only the category and numeric schema tag — never the raw payload.
    const schemaTag = Number.isInteger(payload.schemaVersion) ? payload.schemaVersion : "unknown";
    console.warn(`[Usage] muse: unsupported schemaVersion (${schemaTag})`);
    return {
      plan: "Muse",
      message: `Muse usage unavailable: unsupported schemaVersion (${schemaTag}).`,
    };
  }

  const reason = cleanStatusDetail(payload.reason);
  const hint = cleanStatusDetail(payload.hint);
  if (reason || hint) {
    const detail = hint || reason;
    return {
      plan: "Muse",
      message: /sign.?in|log.?in|auth/i.test(`${reason} ${hint}`)
        ? `Muse CLI is not signed in (${detail}).`
        : `Muse usage unavailable: ${detail}`,
    };
  }

  const allowance = payload.allowance && typeof payload.allowance === "object"
    ? payload.allowance
    : null;
  const quotas = {};
  const windowQuota = percentQuota(allowance?.window);
  const weeklyQuota = percentQuota(allowance?.weekly);
  if (windowQuota) quotas.Window = windowQuota;
  if (weeklyQuota) quotas.Weekly = weeklyQuota;

  if (Object.keys(quotas).length === 0) {
    return {
      plan: "Muse",
      message: "Muse usage unavailable: no subscription allowance windows reported.",
    };
  }

  const tier = cleanStatusDetail(allowance.tier);
  return { plan: tier || "Muse", quotas };
}

function makeTimeoutError(timeoutMs) {
  return Object.assign(new Error(`muse usage timed out after ${timeoutMs} ms`), {
    name: "TimeoutError",
  });
}

/**
 * Spawn `<MUSE_CLI_BIN|muse> usage --json` under the restricted CLI env and a
 * bounded timeout. Resolves the parsed stdout string; rejects on error/timeout.
 */
function runMuseUsageCli({ spawnFn = spawn, timeoutMs = MUSE_USAGE_TIMEOUT_MS } = {}) {
  const binary = MUSE_CLI_CONFIG.binary || "muse";
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnFn(binary, ["usage", "--json"], {
        env: buildMuseCliChildEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(error);
      return;
    }

    let stdout = "";
    let settled = false;
    let killTimer = null;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      fn(value);
    };

    const timer = setTimeout(() => {
      child.kill?.("SIGTERM");
      killTimer = setTimeout(() => child.kill?.("SIGKILL"), 1000);
      killTimer.unref?.();
      finish(reject, makeTimeoutError(timeoutMs));
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk) => {
      if (stdout.length < MAX_OUTPUT_BYTES) stdout += chunk.toString();
    });
    // Drain stderr without retaining it: it may name accounts or proxy URLs.
    child.stderr?.on("data", () => {});
    child.on("error", (error) => finish(reject, error));
    child.on("close", (code) => {
      if (settled) return;
      if (code !== 0) {
        finish(reject, new Error(`muse usage exited with code ${code}`));
        return;
      }
      finish(resolve, stdout);
    });
  });
}

/**
 * Read the signed-in Muse Code CLI's subscription quota (window + weekly).
 * @param {object} options - { spawnFn, timeoutMs, force, forceRefresh }
 */
export async function getMuseUsage(options = {}) {
  const binary = MUSE_CLI_CONFIG.binary || "muse";
  const bypassCache = options.forceRefresh === true || options.force === true;
  const cached = !bypassCache ? usageCache.get(binary) : null;
  if (cached && cached.expiresAt > Date.now()) return cached.result;

  try {
    const stdout = await runMuseUsageCli(options);
    const usage = parseMuseUsageOutput(stdout);
    rememberUsage(
      binary,
      usage,
      usage.quotas ? MUSE_USAGE_CACHE_TTL_MS : FAILURE_COOLDOWN_MS,
    );
    return usage;
  } catch (error) {
    const category = describeFailure(error);
    console.warn(`[Usage] muse: ${category}`);
    const failure = {
      plan: "Muse",
      message: `Muse usage unavailable: ${category}.`,
    };
    if (!options.signal?.aborted) rememberUsage(binary, failure, FAILURE_COOLDOWN_MS);
    return failure;
  }
}
