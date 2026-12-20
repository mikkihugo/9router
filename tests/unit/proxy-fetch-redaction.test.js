// Proxy errors from undici or protocol adapters can embed the full proxy URL
// (http://user:pass@host:port). Server logs and strictProxy errors must never
// leak those credentials.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { undiciFetchMock } = vi.hoisted(() => ({ undiciFetchMock: vi.fn() }));

vi.mock("undici", async (importOriginal) => ({
  ...(await importOriginal()),
  fetch: undiciFetchMock,
}));

const { proxyAwareFetch, resetDirectDispatchersForTests } = await import("../../open-sse/utils/proxyFetch.js");

const PROXY_WITH_CREDS = "http://alice:s3cr3t-proxy-pass@127.0.0.1:3128";

describe("proxyFetch error redaction", () => {
  beforeEach(() => {
    resetDirectDispatchersForTests();
    undiciFetchMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("redacts proxy userinfo from console.warn when falling back to direct", async () => {
    undiciFetchMock.mockRejectedValue(new Error(`CONNECT tunnel failed via ${PROXY_WITH_CREDS}`));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const directFetch = vi.fn(async () => new Response("direct-ok", { status: 200 }));

    const res = await proxyAwareFetch(
      "https://api.example.com/v1/models",
      { directFetch },
      { connectionProxyEnabled: true, connectionProxyUrl: PROXY_WITH_CREDS },
    );

    expect(res.status).toBe(200);
    expect(directFetch).toHaveBeenCalledTimes(1);
    const logged = warn.mock.calls.map((args) => args.join(" ")).join("\n");
    expect(logged).toContain("[ProxyFetch] Proxy failed");
    expect(logged).not.toContain("s3cr3t-proxy-pass");
    expect(logged).not.toContain("alice");
    expect(logged).toContain("CONNECT tunnel failed via http://***@127.0.0.1:3128");
  });

  it("redacts adapter proxy userinfo from strictProxy errors while keeping diagnostics", async () => {
    const directFetch = Object.assign(
      vi.fn(async () => { throw new Error(`adapter tunnel to ${PROXY_WITH_CREDS} refused`); }),
      { proxyCapable: true },
    );

    await expect(proxyAwareFetch(
      "https://api.example.com/v1/models",
      { directFetch },
      { connectionProxyEnabled: true, connectionProxyUrl: PROXY_WITH_CREDS, strictProxy: true },
    )).rejects.toThrow("[ProxyFetch] Proxy required but failed (strictProxy=true): adapter tunnel to http://***@127.0.0.1:3128 refused");
  });

  it("redacts schemeless proxy userinfo from a non-strict adapter error and keeps its type", async () => {
    class AdapterTunnelError extends Error {}
    const directFetch = Object.assign(
      vi.fn(async () => { throw new AdapterTunnelError("proxy alice:s3cr3t-proxy-pass@proxy.internal:3128 refused"); }),
      { proxyCapable: true },
    );

    const failure = await proxyAwareFetch(
      "https://api.example.com/v1/models",
      { directFetch },
      { connectionProxyEnabled: true, connectionProxyUrl: PROXY_WITH_CREDS },
    ).catch((error) => error);

    expect(failure).toBeInstanceOf(AdapterTunnelError);
    expect(`${failure.message}\n${failure.stack}`).not.toMatch(/alice|s3cr3t/);
    expect(failure.message).toBe("proxy ***@proxy.internal:3128 refused");
  });
});
