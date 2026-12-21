/**
 * #3412 (defect 1) — "Health check timeout after 60000ms" reported a tunnel as
 * failed while it was already serving.
 *
 * `enableTunnel()` gated on `waitForHealth(publicUrl)` — the relay only. The
 * direct `*.trycloudflare.com` URL was probed afterwards and only as a
 * best-effort log line, so a relay registration that propagated slower than the
 * 60 s budget failed the whole enable, with no retry and no grace period.
 *
 * The gate now takes candidates in preference order and is satisfied by whichever
 * answers first.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const resolveDns = vi.fn(async () => true);
vi.mock("../../src/lib/tunnel/shared/dnsResolver.js", () => ({ resolveDns }));

const tunnel = vi.hoisted(() => ({
  running: vi.fn(),
  spawn: vi.fn(),
  kill: vi.fn(),
  load: vi.fn(),
  save: vi.fn(),
  update: vi.fn(),
}));
vi.mock("../../src/lib/tunnel/cloudflare/cloudflared.js", () => ({
  isCloudflaredRunning: tunnel.running,
  spawnQuickTunnel: tunnel.spawn,
  killCloudflared: tunnel.kill,
  setUnexpectedExitHandler: vi.fn(),
}));
vi.mock("../../src/lib/tunnel/cloudflare/pid.js", () => ({ clearPid: vi.fn() }));
vi.mock("../../src/lib/tunnel/shared/state.js", () => ({
  loadState: tunnel.load,
  saveState: tunnel.save,
  generateShortId: () => "abc123",
}));
vi.mock("@/lib/localDb", () => ({
  getSettings: vi.fn(),
  updateSettings: tunnel.update,
}));

const { waitForHealth } = await import("../../src/lib/tunnel/cloudflare/healthCheck.js");
const { HEALTH_CHECK } = await import("../../src/lib/tunnel/cloudflare/config.js");

const RELAY = "https://rabc123.abc-tunnel.us";
const DIRECT = "https://tall-cats-run.trycloudflare.com";

/** Answer /api/health with 200 only for the listed origins. */
function serveHealthy(...aliveOrigins) {
  const attempts = [];
  globalThis.fetch = vi.fn(async (url) => {
    const origin = String(url).replace(/\/api\/health$/, "");
    attempts.push(origin);
    return { ok: aliveOrigins.includes(origin), status: aliveOrigins.includes(origin) ? 200 : 404 };
  });
  return attempts;
}

describe("tunnel health gate accepts either URL (#3412)", () => {
  const realFetch = globalThis.fetch;

  beforeEach(() => { resolveDns.mockClear(); });
  afterEach(() => { globalThis.fetch = realFetch; vi.useRealTimers(); });

  it("returns the relay when the relay answers", async () => {
    serveHealthy(RELAY, DIRECT);
    await expect(waitForHealth([RELAY, DIRECT])).resolves.toBe(RELAY);
  });

  it("accepts the direct URL when the relay is not registered yet", async () => {
    const attempts = serveHealthy(DIRECT);

    await expect(waitForHealth([RELAY, DIRECT])).resolves.toBe(DIRECT);
    // The relay keeps its preference: it is still tried first each round.
    expect(attempts[0]).toBe(RELAY);
  });

  it("still accepts a single URL argument", async () => {
    serveHealthy(RELAY);
    await expect(waitForHealth(RELAY)).resolves.toBe(RELAY);
  });

  it("ignores empty candidates and rejects when there are none", async () => {
    serveHealthy(DIRECT);
    await expect(waitForHealth([null, DIRECT, undefined])).resolves.toBe(DIRECT);
    await expect(waitForHealth([null, ""])).rejects.toThrow(/at least one URL/);
  });

  it("times out only when no candidate answers", async () => {
    vi.useFakeTimers();
    serveHealthy();

    const pending = waitForHealth([RELAY, DIRECT]);
    const assertion = expect(pending).rejects.toThrow(
      `Health check timeout after ${HEALTH_CHECK.timeoutMs}ms`,
    );
    await vi.advanceTimersByTimeAsync(HEALTH_CHECK.timeoutMs + HEALTH_CHECK.intervalMs);
    await assertion;
  });

  it("honours the cancel token", async () => {
    serveHealthy();
    await expect(waitForHealth([RELAY, DIRECT], { cancelled: true })).rejects.toThrow("cancelled");
  });

  it("does not probe a host whose DNS does not resolve", async () => {
    resolveDns.mockResolvedValueOnce(false);
    const attempts = serveHealthy(RELAY, DIRECT);

    await expect(waitForHealth([RELAY, DIRECT])).resolves.toBe(DIRECT);
    expect(attempts).toEqual([DIRECT]);
  });
});

describe("quick-tunnel recovery and endpoint selection", () => {
  const realFetch = globalThis.fetch;
  const saved = { shortId: "abc123", tunnelUrl: DIRECT };

  beforeEach(() => {
    vi.clearAllMocks();
    tunnel.running.mockReturnValue(true);
    tunnel.load.mockReturnValue(saved);
  });
  afterEach(() => { globalThis.fetch = realFetch; vi.useRealTimers(); });

  it("reuses a healthy direct tunnel during a relay outage", async () => {
    const { enableTunnel } = await import("../../src/lib/tunnel/cloudflare/manager.js");
    serveHealthy(DIRECT);
    await expect(enableTunnel()).resolves.toMatchObject({ tunnelUrl: DIRECT, alreadyRunning: true });
    expect(tunnel.kill).not.toHaveBeenCalled();
  });

  it("keeps the existing connector when the direct endpoint recovers after a failed round", async () => {
    const { enableTunnel } = await import("../../src/lib/tunnel/cloudflare/manager.js");
    const replacement = "https://new-quick-tunnel.trycloudflare.com";
    tunnel.spawn.mockResolvedValue({ tunnelUrl: replacement });
    let directAttempts = 0;
    globalThis.fetch = vi.fn(async (url, options) => {
      if (options?.method === "POST") return { ok: true };
      return { ok: url === `${replacement}/api/health` || (url === `${DIRECT}/api/health` && ++directAttempts > 1) };
    });

    vi.useFakeTimers();
    const pending = enableTunnel();
    await vi.advanceTimersByTimeAsync(HEALTH_CHECK.staleConfirmationMs);
    await expect(pending).resolves.toMatchObject({ tunnelUrl: DIRECT, alreadyRunning: true });
    expect(tunnel.kill).not.toHaveBeenCalled();
  });

  it("replaces a running but unreachable tunnel even if relay registration fails", async () => {
    const { enableTunnel } = await import("../../src/lib/tunnel/cloudflare/manager.js");
    const replacement = "https://new-quick-tunnel.trycloudflare.com";
    tunnel.spawn.mockResolvedValue({ tunnelUrl: replacement });
    const fetchHealth = vi.fn(async (url) => ({ ok: url === `${replacement}/api/health` }));
    globalThis.fetch = vi.fn(async (url, options) => {
      if (options?.method === "POST") throw new Error("Relay unavailable");
      return fetchHealth(url);
    });

    vi.useFakeTimers();
    const pending = enableTunnel();
    await vi.advanceTimersByTimeAsync(HEALTH_CHECK.staleConfirmationMs - 1);
    expect(tunnel.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toMatchObject({ tunnelUrl: replacement });
    expect(tunnel.kill).toHaveBeenCalledOnce();
    expect(tunnel.save).toHaveBeenCalledWith({ shortId: "abc123", tunnelUrl: replacement });
  });

  it("recovers immediately when there is no running connector", async () => {
    const { enableTunnel } = await import("../../src/lib/tunnel/cloudflare/manager.js");
    const replacement = "https://new-quick-tunnel.trycloudflare.com";
    tunnel.running.mockReturnValue(false);
    tunnel.spawn.mockResolvedValue({ tunnelUrl: replacement });
    serveHealthy(RELAY);

    vi.useFakeTimers();
    const pending = enableTunnel();
    await vi.advanceTimersByTimeAsync(0);
    expect(tunnel.spawn).toHaveBeenCalledOnce();
    await expect(pending).resolves.toMatchObject({ tunnelUrl: replacement });
  });

  it("does not replace a connector after the enable has been superseded", async () => {
    const { enableTunnel } = await import("../../src/lib/tunnel/cloudflare/manager.js");
    serveHealthy();
    vi.useFakeTimers();
    const pending = enableTunnel();
    const cancelled = expect(pending).rejects.toThrow("tunnel cancelled");
    await vi.advanceTimersByTimeAsync(0);

    serveHealthy(RELAY);
    await expect(enableTunnel()).resolves.toMatchObject({ alreadyRunning: true });
    await vi.advanceTimersByTimeAsync(HEALTH_CHECK.staleConfirmationMs);
    await cancelled;
    expect(tunnel.kill).not.toHaveBeenCalled();
  });

  it("returns the direct URL for copying when only it passes browser health", async () => {
    const { clientPingAny } = await import("../../src/app/(dashboard)/dashboard/endpoint/endpointPing.js");
    serveHealthy(DIRECT);
    await expect(clientPingAny(RELAY, DIRECT)).resolves.toBe(DIRECT);
  });
});
