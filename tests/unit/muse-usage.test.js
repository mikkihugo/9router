// Muse subscription usage: spawns `muse usage --json` under the restricted CLI
// env, maps window + weekly percent used to remainingPercentage quotas, and
// caches successes (~60s) and failures (FAILURE_COOLDOWN_MS). All CLI I/O mocked.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));

vi.mock("node:child_process", () => ({
  spawn: (...args) => spawnMock(...args),
}));

const {
  MUSE_USAGE_CACHE_TTL_MS,
  MUSE_USAGE_TIMEOUT_MS,
  clearMuseUsageCache,
  getMuseUsage,
} = await import("../../open-sse/services/usage/muse.js");
const { getUsageForProvider } = await import("../../open-sse/services/usage.js");
const { USAGE_SUPPORTED_PROVIDERS } = await import("../../src/shared/constants/providers.js");
const {
  getRemainingPercentage,
  parseQuotaData,
} = await import("../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/utils.js");
const { buildMuseCliChildEnv } = await import("../../open-sse/services/museCliHost.js");
const { MUSE_CLI_CONFIG } = await import("../../open-sse/config/runtimeConfig.js");

const WINDOW_RESET_MS = Date.UTC(2026, 11, 20, 9, 0, 0);
const WEEKLY_RESET_MS = Date.UTC(2026, 11, 27, 0, 0, 0);
const LEAK_CANARY = "sk-muse-test-secret-canary";

function makePayload(overrides = {}) {
  return {
    schemaVersion: 1,
    allowance: {
      tier: "Muse Code Power Usage",
      window: { usedPercent: 0, resetsAtMs: WINDOW_RESET_MS },
      weekly: { usedPercent: 48, resetsAtMs: WEEKLY_RESET_MS },
      asOfMs: Date.UTC(2026, 11, 20, 4, 0, 0),
      source: "mint",
    },
    reason: null,
    hint: null,
    ...overrides,
  };
}

function makeFakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn(() => true);
  return child;
}

function queueCliRun({ payload, stdout, code = 0, stderr = "" } = {}) {
  const child = makeFakeChild();
  spawnMock.mockImplementationOnce(() => {
    queueMicrotask(() => {
      if (stderr) child.stderr.emit("data", Buffer.from(stderr));
      if (stdout !== undefined) child.stdout.emit("data", Buffer.from(stdout));
      else if (payload !== undefined) {
        child.stdout.emit("data", Buffer.from(`launcher notice\n${JSON.stringify(payload)}\n`));
      }
      child.emit("close", code);
    });
    return child;
  });
  return child;
}

beforeEach(() => {
  clearMuseUsageCache();
  spawnMock.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete process.env.NINEROUTER_TEST_PROVIDER_SECRET;
});

describe("muse usage dispatch and registry", () => {
  it("test_muse_registry_and_dispatch_when_usage_requested_routes_to_muse_handler", async () => {
    expect(USAGE_SUPPORTED_PROVIDERS).toContain("muse");
    queueCliRun({ payload: makePayload() });

    const usage = await getUsageForProvider({ provider: "muse", authType: "oauth", accessToken: "tok" });

    expect(usage.message).toBeUndefined();
    expect(usage.plan).toBe("Muse Code Power Usage");
    expect(usage.quotas.Weekly.used).toBe(48);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("test_muse_spawn_when_invoked_uses_json_flag_and_scrubs_provider_secrets_from_env", async () => {
    process.env.NINEROUTER_TEST_PROVIDER_SECRET = LEAK_CANARY;
    queueCliRun({ payload: makePayload() });

    await getMuseUsage();

    const [bin, args, opts] = spawnMock.mock.calls[0];
    expect(bin).toBe(MUSE_CLI_CONFIG.binary || "muse");
    expect(args).toEqual(["usage", "--json"]);
    expect(opts.env).toEqual(buildMuseCliChildEnv());
    expect(opts.env.HOME).toBe(process.env.HOME);
    expect(opts.env.NINEROUTER_TEST_PROVIDER_SECRET).toBeUndefined();
    expect(JSON.stringify(opts.env)).not.toContain(LEAK_CANARY);
    expect(opts.stdio).toEqual(["ignore", "pipe", "pipe"]);
  });
});

describe("muse usage payload mapping", () => {
  it("test_muse_when_window_is_zero_and_weekly_48_maps_remaining_percentages_and_reset_times", async () => {
    queueCliRun({ payload: makePayload() });

    const usage = await getMuseUsage();

    expect(usage.plan).toBe("Muse Code Power Usage");
    expect(usage.quotas.Window).toEqual({
      used: 0,
      total: 100,
      remainingPercentage: 100,
      resetAt: new Date(WINDOW_RESET_MS).toISOString(),
    });
    expect(usage.quotas.Weekly).toEqual({
      used: 48,
      total: 100,
      remainingPercentage: 52,
      resetAt: new Date(WEEKLY_RESET_MS).toISOString(),
    });
    // UI helper must read remainingPercentage (100 / 52), never absolute remaining.
    expect(getRemainingPercentage(usage.quotas.Window)).toBe(100);
    expect(getRemainingPercentage(usage.quotas.Weekly)).toBe(52);
  });

  it("test_dashboard_parseQuotaData_when_muse_usage_maps_window_and_weekly_rows", async () => {
    queueCliRun({ payload: makePayload() });

    const usage = await getMuseUsage();
    const rows = parseQuotaData("muse", usage);

    expect(rows).toEqual([
      {
        name: "Window",
        used: 0,
        total: 100,
        remainingPercentage: 100,
        resetAt: new Date(WINDOW_RESET_MS).toISOString(),
      },
      {
        name: "Weekly",
        used: 48,
        total: 100,
        remainingPercentage: 52,
        resetAt: new Date(WEEKLY_RESET_MS).toISOString(),
      },
    ]);
  });

  it("test_muse_when_weekly_usage_exceeds_100_clamps_remaining_percentage_to_zero", async () => {
    const payload = makePayload();
    payload.allowance.weekly.usedPercent = 140;
    queueCliRun({ payload });

    const usage = await getMuseUsage();

    expect(usage.quotas.Weekly.remainingPercentage).toBe(0);
    expect(getRemainingPercentage(usage.quotas.Weekly)).toBe(0);
  });
});

describe("muse usage unavailable and failure states", () => {
  it("test_muse_when_not_signed_in_reason_and_hint_returns_clear_unavailable_state", async () => {
    queueCliRun({
      payload: makePayload({
        allowance: null,
        reason: "not_signed_in",
        hint: "Run muse login to sign in",
      }),
    });

    const usage = await getMuseUsage();

    expect(usage.quotas).toBeUndefined();
    expect(usage.message).toMatch(/not signed in/i);
    expect(usage.message).toContain("muse login");
  });

  it("test_muse_when_stdout_is_malformed_json_returns_invalid_json_category_without_leaking_output", async () => {
    queueCliRun({ stdout: `notice\n{broken json ${LEAK_CANARY}\n` });

    const usage = await getMuseUsage();

    expect(usage.message).toBe("Muse usage unavailable: invalid JSON in response.");
    expect(usage.quotas).toBeUndefined();
    expect(console.warn).toHaveBeenCalledWith("[Usage] muse: invalid JSON in response");
    expect(JSON.stringify(console.warn.mock.calls)).not.toContain(LEAK_CANARY);
  });

  it("test_muse_when_cli_hangs_times_out_kills_child_and_reports_timeout_category", async () => {
    vi.useFakeTimers();
    const child = makeFakeChild();
    spawnMock.mockReturnValueOnce(child);

    const pending = getMuseUsage();
    await vi.advanceTimersByTimeAsync(MUSE_USAGE_TIMEOUT_MS);
    const usage = await pending;

    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(usage.message).toBe("Muse usage unavailable: timed out.");
    expect(usage.quotas).toBeUndefined();
  });

  it("test_muse_when_schema_version_unsupported_returns_unavailable_and_logs_warning", async () => {
    const payload = makePayload({ schemaVersion: 99 });
    payload.allowance.tier = `tier-${LEAK_CANARY}`;
    queueCliRun({ payload });

    const usage = await getMuseUsage();

    expect(usage.quotas).toBeUndefined();
    expect(usage.message).toMatch(/unsupported schemaVersion \(99\)/);
    expect(console.warn).toHaveBeenCalledWith("[Usage] muse: unsupported schemaVersion (99)");
    expect(JSON.stringify(console.warn.mock.calls)).not.toContain(LEAK_CANARY);
  });

  it("test_muse_when_cli_exits_nonzero_reports_request_failed_and_hides_stderr", async () => {
    queueCliRun({ code: 1, stderr: `auth failed for ${LEAK_CANARY}` });

    const usage = await getMuseUsage();

    expect(usage.message).toBe("Muse usage unavailable: request failed.");
    expect(JSON.stringify(usage)).not.toContain(LEAK_CANARY);
    expect(JSON.stringify(console.warn.mock.calls)).not.toContain(LEAK_CANARY);
  });
});

describe("muse usage cache and failure cooldown", () => {
  it("test_muse_when_called_within_ttl_spawns_once_then_refetches_after_ttl", async () => {
    vi.useFakeTimers();
    queueCliRun({ payload: makePayload() });
    queueCliRun({ payload: makePayload() });

    const first = await getMuseUsage();
    const second = await getMuseUsage();
    expect(second).toEqual(first);
    expect(spawnMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(MUSE_USAGE_CACHE_TTL_MS + 1);
    await getMuseUsage();
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it("test_muse_when_first_call_fails_cooldown_serves_cached_failure_until_expiry", async () => {
    vi.useFakeTimers();
    queueCliRun({ code: 1, stderr: LEAK_CANARY });
    queueCliRun({ payload: makePayload() });

    const failed = await getMuseUsage();
    expect(failed.message).toBe("Muse usage unavailable: request failed.");
    expect(spawnMock).toHaveBeenCalledTimes(1);

    // Healthy upstream is still not spawned during the 60s failure cooldown.
    await vi.advanceTimersByTimeAsync(30 * 1000);
    const cooled = await getMuseUsage();
    expect(cooled.message).toBe(failed.message);
    expect(spawnMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(31 * 1000);
    const recovered = await getMuseUsage();
    expect(recovered.quotas.Weekly.used).toBe(48);
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });
});
