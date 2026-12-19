/**
 * Release MiniMax plan-limit locks once the plan quota is back.
 *
 * A "Token Plan usage limit" error locks the whole account for up to 30 minutes
 * (open-sse/config/errorConfig.js). The weekly window can reset, or credits can be
 * added, long before that lock ends. Before reporting every account as limited,
 * ask MiniMax's quota endpoint whether the plan has capacity again and clear the
 * stale lock when it does.
 *
 * Consumer: getProviderCredentials in auth.js (RATE_LIMIT_RECOVERY).
 * Falsifier: after a weekly reset the endpoint still reports 100% for the key, or
 * a locked account stays locked although the endpoint reports capacity.
 */

import { getProviderConnections, updateProviderConnection } from "@/lib/localDb";
import { isModelLockActive, buildClearModelLocksUpdate } from "open-sse/services/accountFallback.js";
import * as log from "../utils/logger.js";

const QUOTA_URL = "https://api.minimax.io/backend/account/token_plan/remains_percent";
const QUOTA_POOL_NAME = "general";
const EXHAUSTED_PERCENT = 100;
const PLAN_LIMIT_STATUSES = new Set([402, 429]);
// A genuinely limited account keeps failing requests, so cap the probes at one
// quota read per connection every 5 min instead of adding one GET per request.
const PROBE_TTL_MS = 300_000;
const REQUEST_TIMEOUT_MS = 10_000;
const probeTimes = new Map();

function parsePercent(value) {
  if (value === null || value === undefined) return null;
  const percent = Number.parseFloat(String(value));
  return Number.isFinite(percent) ? percent : null;
}

/**
 * True only when a live quota payload explicitly shows capacity: the weekly window
 * is below 100% and the 5-hour window is either absent or below 100%. An error
 * payload or missing data returns false so the lock stays.
 * @param {object|null|undefined} payload
 * @returns {boolean}
 */
export function isMinimaxQuotaAvailable(payload) {
  const rows = Array.isArray(payload?.model_remains) ? payload.model_remains : [];
  const pool = rows.find((row) => row?.model_name === QUOTA_POOL_NAME);
  if (!pool) return false;
  const weekly = parsePercent(pool.current_weekly_total_percent);
  if (weekly === null || weekly >= EXHAUSTED_PERCENT) return false;
  const fiveHour = parsePercent(pool.current_5h_total_percent);
  return fiveHour === null || fiveHour < EXHAUSTED_PERCENT;
}

async function probeConnection(connection) {
  try {
    const response = await fetch(QUOTA_URL, {
      headers: { Authorization: `Bearer ${connection.apiKey}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return false;
    if (!isMinimaxQuotaAvailable(await response.json())) return false;

    await updateProviderConnection(connection.id, {
      testStatus: "active",
      ...buildClearModelLocksUpdate(connection),
    });
    log.info("AUTH", `minimax | plan quota is back, cleared locks for ${connection.id?.slice(0, 8)}`);
    return true;
  } catch (error) {
    log.debug("AUTH", `minimax | quota recovery probe failed: ${error.message}`);
    return false;
  }
}

/**
 * Probe locked MiniMax API-key connections and clear locks the plan has released.
 * @param {string} providerId - resolved provider id
 * @param {string|null} model - requested model
 * @returns {Promise<boolean>} true when at least one connection was unlocked
 */
export async function recoverMinimaxRateLimitLocks(providerId, model) {
  if (providerId !== "minimax") return false;

  try {
    const connections = await getProviderConnections({ provider: providerId, isActive: true });
    const now = Date.now();
    for (const [id, probedAt] of probeTimes) {
      if (now - probedAt >= PROBE_TTL_MS) probeTimes.delete(id);
    }

    const locked = connections.filter((conn) =>
      conn.apiKey && isModelLockActive(conn, model) && PLAN_LIMIT_STATUSES.has(Number(conn.errorCode))
    );

    let recovered = false;
    for (const conn of locked) {
      if (now - (probeTimes.get(conn.id) || 0) < PROBE_TTL_MS) continue;
      // Claim the slot before awaiting so concurrent requests share one probe.
      probeTimes.set(conn.id, now);
      if (await probeConnection(conn)) recovered = true;
    }
    return recovered;
  } catch (error) {
    log.debug("AUTH", `minimax | quota recovery failed: ${error.message}`);
    return false;
  }
}
