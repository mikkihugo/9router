/**
 * Release MiniMax plan-limit locks once the plan quota is back.
 *
 * A "Token Plan usage limit" error locks the whole account for up to 30 minutes
 * (open-sse/config/errorConfig.js). The weekly window can reset, or credits can be
 * added, long before that lock ends. Before reporting every account as limited,
 * ask MiniMax's quota endpoint whether the plan has capacity again and clear the
 * stale account-wide lock when it does.
 *
 * Only the account-wide lock written for the plan limit is cleared. Model locks and
 * the health state of the connection belong to other failures and stay as they are.
 *
 * Consumer: getProviderCredentials in auth.js (RATE_LIMIT_RECOVERY).
 * Falsifier: after a weekly reset the endpoint still reports 100% used for the key,
 * or a locked account stays locked although the endpoint reports capacity.
 */

import { getProviderConnections, updateProviderConnection } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { isModelLockActive, MODEL_LOCK_ALL } from "open-sse/services/accountFallback.js";
import { describeFailure } from "open-sse/utils/describeFailure.js";
import * as log from "../utils/logger.js";

const QUOTA_URL = "https://api.minimax.io/backend/account/token_plan/remains_percent";
const QUOTA_POOL_NAME = "general";
const PLAN_LIMIT_TEXT = "token plan usage limit";
const EXHAUSTED_PERCENT = 100;
// A genuinely limited account keeps failing requests, so cap the probes at one
// quota read per connection every 5 min instead of adding one GET per request.
const PROBE_TTL_MS = 300_000;
const REQUEST_TIMEOUT_MS = 10_000;
const PROXY_CONFIG_ERROR_SOURCE = "error";
const probeTimes = new Map();

function parsePercent(value) {
  if (value === null || value === undefined) return null;
  const percent = Number.parseFloat(String(value));
  return Number.isFinite(percent) ? percent : null;
}

/**
 * True only when a live quota payload explicitly shows capacity. MiniMax reports
 * consumption in `current_weekly_used_percent` and `current_interval_used_percent`
 * (the `*_total_percent` fields are the size of the quota, not its use). The weekly
 * value is required; the interval value is optional because a plan can have no
 * interval window. An error payload or missing data returns false so the lock stays.
 * @param {object|null|undefined} payload
 * @returns {boolean}
 */
export function isMinimaxQuotaAvailable(payload) {
  const rows = Array.isArray(payload?.model_remains) ? payload.model_remains : [];
  const pool = rows.find((row) => row?.model_name === QUOTA_POOL_NAME);
  if (!pool) return false;
  const weeklyUsed = parsePercent(pool.current_weekly_used_percent);
  if (weeklyUsed === null || weeklyUsed >= EXHAUSTED_PERCENT) return false;
  const intervalUsed = parsePercent(pool.current_interval_used_percent);
  return intervalUsed === null || intervalUsed < EXHAUSTED_PERCENT;
}

// proxyPoolId must reach proxyAwareFetch: with strictProxy it is how the fetch
// knows a proxy was intended and refuses to go direct when the pool resolves to
// nothing (an inactive or empty pool, #4333).
function buildProxyOptions(config) {
  return {
    proxyPoolId: config.proxyPoolId || undefined,
    connectionProxyEnabled: config.connectionProxyEnabled === true,
    connectionProxyUrl: config.connectionProxyUrl || "",
    connectionNoProxy: config.connectionNoProxy || "",
    vercelRelayUrl: config.vercelRelayUrl || "",
    strictProxy: config.strictProxy === true,
  };
}

// Other failures without a model also write an account-wide lock (a 5xx, a generic
// 429). Only the lock written for the plan limit is the quota's to release.
function isPlanLimitLock(connection, model) {
  return Boolean(connection.apiKey)
    && Boolean(connection[MODEL_LOCK_ALL])
    && isModelLockActive(connection, model)
    && String(connection.lastError || "").toLowerCase().includes(PLAN_LIMIT_TEXT);
}

/**
 * Clear the account-wide lock only if it is still the one the probe started from.
 * A plan-limit error recorded while the probe was in flight changes the lock or the
 * failure time, and its lock must survive an older, successful probe.
 */
async function clearLockIfUnchanged(connection) {
  const current = (await getProviderConnections({ provider: connection.provider, isActive: true }))
    .find((candidate) => candidate.id === connection.id);
  if (!current) return false;
  if (current[MODEL_LOCK_ALL] !== connection[MODEL_LOCK_ALL] || current.lastErrorAt !== connection.lastErrorAt) {
    return false;
  }
  await updateProviderConnection(connection.id, { [MODEL_LOCK_ALL]: null });
  return true;
}

async function probeConnection(connection) {
  try {
    const proxyConfig = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
    // The proxy settings could not be read: probing anyway could bypass a required proxy.
    if (proxyConfig?.source === PROXY_CONFIG_ERROR_SOURCE) {
      log.warn("AUTH", `minimax | quota probe skipped for ${connection.id?.slice(0, 8)}: proxy settings unreadable`);
      return false;
    }
    const response = await proxyAwareFetch(QUOTA_URL, {
      headers: { Authorization: `Bearer ${connection.apiKey}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }, buildProxyOptions(proxyConfig || {}));
    if (!response.ok) return false;
    if (!isMinimaxQuotaAvailable(await response.json())) return false;
    if (!(await clearLockIfUnchanged(connection))) return false;

    log.info("AUTH", `minimax | plan quota is back, cleared account lock for ${connection.id?.slice(0, 8)}`);
    return true;
  } catch (error) {
    log.debug("AUTH", `minimax | quota recovery probe failed: ${describeFailure(error)}`);
    return false;
  }
}

/**
 * Probe MiniMax API-key connections that hold a plan-limit lock and clear the locks
 * the plan has released.
 *
 * Scope (`doubt=1`): only `minimax` Token Plan API keys are probed here.
 * `minimax-code` / `minimax-code-global` OAuth connections read M Plan windows
 * from `{platform}/v1/api/openplatform/coding_plan/remains` with `X-Group-Id`
 * from the signed membership API (`open-sse/services/minimaxCodeUsage.js`), not
 * from `api.minimax.io/backend/account/token_plan/remains_percent`, and lease
 * connections hold no accessToken at all. Sending a Code OAuth bearer token to
 * this Token Plan endpoint is not a supported contract.
 * Falsifier: MiniMax documents `token_plan/remains_percent` accepting mcode
 * OAuth access tokens and returning `*_used_percent` without `X-Group-Id`.
 *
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

    let recovered = false;
    for (const conn of connections.filter((candidate) => isPlanLimitLock(candidate, model))) {
      if (now - (probeTimes.get(conn.id) || 0) < PROBE_TTL_MS) continue;
      // Claim the slot before awaiting so concurrent requests share one probe.
      probeTimes.set(conn.id, now);
      if (await probeConnection(conn)) recovered = true;
    }
    return recovered;
  } catch (error) {
    log.debug("AUTH", `minimax | quota recovery failed: ${describeFailure(error)}`);
    return false;
  }
}
