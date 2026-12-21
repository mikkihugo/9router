// Proxy errors from undici or protocol adapters can embed the full proxy URL
// (http://user:pass@host:port). Server logs and strictProxy errors must never
// leak those credentials.
import fs from "node:fs";
import { inspect } from "node:util";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { undiciFetchMock, dnsMockState } = vi.hoisted(() => ({
  undiciFetchMock: vi.fn(),
  dnsMockState: { error: null },
}));

vi.mock("undici", async (importOriginal) => ({
  ...(await importOriginal()),
  fetch: undiciFetchMock,
}));

vi.mock("dns", async (importOriginal) => ({
  ...(await importOriginal()),
  Resolver: class FakeResolver {
    setServers() {}
    resolve4(_hostname, callback) {
      callback(dnsMockState.error, null);
    }
  },
}));

const { proxyAwareFetch, resetDirectDispatchersForTests } = await import("../../open-sse/utils/proxyFetch.js");

const PROXY_WITH_CREDS = "http://alice:s3cr3t-proxy-pass@127.0.0.1:3128";

describe("proxyFetch error redaction", () => {
  beforeEach(() => {
    resetDirectDispatchersForTests();
    undiciFetchMock.mockReset();
    dnsMockState.error = null;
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

  it("rethrows a non-strict adapter failure without proxy credentials in message, cause or custom fields", async () => {
    const adapterError = Object.assign(
      new Error("proxy alice:s3cr3t/pa@ss@proxy.internal:3128 refused", {
        cause: new Error(`dial ${PROXY_WITH_CREDS} failed`),
      }),
      { name: "AdapterTunnelError", code: "ECONNREFUSED", proxyUrl: PROXY_WITH_CREDS },
    );
    const directFetch = Object.assign(
      vi.fn(async () => { throw adapterError; }),
      { proxyCapable: true },
    );

    const failure = await proxyAwareFetch(
      "https://api.example.com/v1/models",
      { directFetch },
      { connectionProxyEnabled: true, connectionProxyUrl: PROXY_WITH_CREDS },
    ).catch((error) => error);

    expect(inspect(failure, { depth: 6, showHidden: true })).not.toMatch(/alice|s3cr3t/);
    expect([failure.name, failure.code, failure.message])
      .toEqual(["AdapterTunnelError", "ECONNREFUSED", "proxy ***@proxy.internal:3128 refused"]);
  });

  it("redacts credentials from the DNS resolve failure warning while keeping the DNS error category", async () => {
    dnsMockState.error = Object.assign(
      new Error("queryA alice:s3cr3t-dns@resolver.internal ENOTFOUND"),
      { code: "ENOTFOUND" },
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const directFetch = vi.fn(async () => new Response("bypass-fallback-ok", { status: 200 }));

    const res = await proxyAwareFetch("https://api2.cursor.sh/v1/models", { directFetch });

    expect(res.status).toBe(200);
    const logged = warn.mock.calls.map((args) => args.join(" ")).join("\n");
    expect(logged).toContain("[ProxyFetch] DNS resolve failed for api2.cursor.sh:");
    expect(logged).toContain("ENOTFOUND");
    expect(logged).not.toContain("alice");
    expect(logged).not.toContain("s3cr3t-dns");
    expect(logged).toContain("***@resolver.internal");
  });

  it("redacts target URL credentials and query from the TLS cert fallback warning while keeping the TLS code", async () => {
    undiciFetchMock
      .mockRejectedValueOnce(Object.assign(new Error("self-signed certificate"), { code: "SELF_SIGNED_CERT_IN_CHAIN" }))
      .mockResolvedValueOnce(new Response("insecure-ok", { status: 200 }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await proxyAwareFetch(
      "https://alice:s3cr3t-url-pass@api.example.com/v1/models?api_key=query-secret",
    );

    expect(res.status).toBe(200);
    expect(undiciFetchMock).toHaveBeenCalledTimes(2);
    const logged = warn.mock.calls.map((args) => args.join(" ")).join("\n");
    expect(logged).toContain("TLS cert verification failed (SELF_SIGNED_CERT_IN_CHAIN)");
    expect(logged).not.toContain("alice");
    expect(logged).not.toContain("s3cr3t-url-pass");
    expect(logged).not.toContain("query-secret");
    expect(logged).toContain("api.example.com");
  });

  it("statically guards the disabled got-scraping block against raw ${e.message} logging", () => {
    const source = fs.readFileSync(
      fileURLToPath(new URL("../../open-sse/utils/proxyFetch.js", import.meta.url)),
      "utf-8",
    );
    expect(source).not.toMatch(/console\.warn\(\x60\[ProxyFetch\] got-scraping[^\n]*\$\{e\.message\}/);
  });
});

describe("toCredentialFreeError", () => {
  it("redacts credentials carried in name and code as well as the message", async () => {
    const { toCredentialFreeError } = await import("../../open-sse/utils/describeFailure.js");
    const safe = toCredentialFreeError(Object.assign(new Error("tunnel refused"), {
      name: "ProxyError http://alice:s3cr3t@proxy:3128",
      code: "E_PROXY alice:s3cr3t@proxy:3128",
    }));
    expect(inspect(safe, { showHidden: true })).not.toMatch(/alice|s3cr3t/);
  });
});

describe("redactUrlCredentials", () => {
  it("strips userinfo in URL and schemeless form and leaves host:port, IPv6 and e-mail text intact", async () => {
    const { redactUrlCredentials } = await import("../../open-sse/utils/describeFailure.js");
    const cases = [
      "connect ECONNREFUSED 10.0.0.1:3128",
      "connect ECONNREFUSED [::1]:3128",
      "notify ops@example.com",
      "via http://alice:pa/ss@proxy:3128 failed",
      "proxy alice:pa/ss@proxy:3128 refused",
    ];
    expect(cases.map(redactUrlCredentials)).toEqual([
      "connect ECONNREFUSED 10.0.0.1:3128",
      "connect ECONNREFUSED [::1]:3128",
      "notify ops@example.com",
      "via http://***@proxy:3128 failed",
      "proxy ***@proxy:3128 refused",
    ]);
  });
});
