import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import {
  redactUrlCredentials,
  toCredentialFreeError,
} from "../../open-sse/utils/describeFailure.js";
import { formatProviderError } from "../../open-sse/utils/error.js";
import { isStaleSocketError } from "../../open-sse/utils/proxyFetch.js";

const REDOS_BUDGET_MS = 50;

describe("redactUrlCredentials linear-time behavior", () => {
  it("redacts 140 KB adversarial inputs without @ or path delimiters within the time budget", { timeout: 20000 }, () => {
    const inputs = [
      ["repeated scheme without @", "http://".repeat(20000)],
      ["repeated bare prefix without @", "a:".repeat(70000)],
      ["single 140 KB token without @", "x".repeat(140000)],
      ["repeated scheme ending in @ without credentials", `${"http://".repeat(20000)}@`],
    ];

    for (const [label, input] of inputs) {
      expect(input.length, label).toBeGreaterThanOrEqual(140000);
      const startedAt = performance.now();
      const redacted = redactUrlCredentials(input);
      const elapsedMs = performance.now() - startedAt;
      expect(elapsedMs, `${label} took ${elapsedMs.toFixed(2)} ms`).toBeLessThan(REDOS_BUDGET_MS);
      expect(redacted, label).not.toContain("user:pass");
    }
  });

  it("still redacts credentials inside a 140 KB token containing @", () => {
    const input = `via http://alice:s3cr3t@${"h".repeat(139980)}:3128 refused`;
    const startedAt = performance.now();
    const redacted = redactUrlCredentials(input);
    const elapsedMs = performance.now() - startedAt;

    expect(elapsedMs).toBeLessThan(REDOS_BUDGET_MS);
    expect(redacted).toBe(`via http://***@${"h".repeat(139980)}:3128 refused`);
  });
});

describe("redactUrlCredentials authority boundary", () => {
  it("keeps the host when @ appears only in the URL query, path or fragment", () => {
    const cases = [
      "request to https://api.example.com/v1?tag=a@b failed",
      "request to https://api.example.com/v1/a@b failed",
      "request to https://api.example.com/v1#section@a failed",
    ];
    expect(cases.map(redactUrlCredentials)).toEqual(cases);
  });

  it("still redacts userinfo with raw slashes or @ in the password before the host", () => {
    const cases = [
      ["via http://alice:pa/ss@proxy:3128 failed", "via http://***@proxy:3128 failed"],
      ["proxy alice:s3cr3t/pa@ss@proxy.internal:3128 refused", "proxy ***@proxy.internal:3128 refused"],
      ["via https://alice:pw@api.example.com/v1?tag=a@b failed", "via https://***@api.example.com/v1?tag=a@b failed"],
      ["via (https://alice:pw@proxy.internal:3128) failed", "via (https://***@proxy.internal:3128) failed"],
    ];
    for (const [input, expected] of cases) {
      expect(redactUrlCredentials(input)).toBe(expected);
    }
  });

  it("fails closed on schemeless label:email ambiguity while redacting port-less bare credentials", () => {
    // `note:foo@bar.com` has the same shape as a port-less `user:pass@host`; redacting both avoids leaking passwords.
    expect(redactUrlCredentials("note:foo@bar.com")).toBe("***@bar.com");
    expect(redactUrlCredentials("queryA alice:s3cr3t-dns@resolver.internal ENOTFOUND")).toBe("queryA ***@resolver.internal ENOTFOUND");
    expect(redactUrlCredentials("proxy alice:pa/ss@proxy:3128 refused")).toBe("proxy ***@proxy:3128 refused");
    expect(redactUrlCredentials("proxy alice:pw@127.0.0.1:3128 refused")).toBe("proxy ***@127.0.0.1:3128 refused");
  });
});

describe("toCredentialFreeError redacted cause", () => {
  it("preserves a redacted cause code and message for ECONNREFUSED without leaking credentials", () => {
    const original = Object.assign(
      new Error("proxy alice:s3cr3t@proxy.internal:3128 refused", {
        cause: Object.assign(
          new Error("connect ECONNREFUSED via http://bob:hunter2@127.0.0.1:3128"),
          { code: "ECONNREFUSED" },
        ),
      }),
      { code: "ECONNREFUSED" },
    );

    const safe = toCredentialFreeError(original);

    expect(safe.cause).toBeDefined();
    expect(safe.cause.code).toBe("ECONNREFUSED");
    expect(safe.cause.message).toBe("connect ECONNREFUSED via http://***@127.0.0.1:3128");
    expect(`${safe.cause.message}\n${safe.cause.stack}`).not.toMatch(/bob|hunter2|alice|s3cr3t/);
    expect(formatProviderError(safe, "openai", "gpt-4", safe.code)).toContain("ECONNREFUSED");
  });

  it("keeps stale-socket classification working when the socket code lives on cause", () => {
    const original = new Error("fetch failed via http://alice:s3cr3t@proxy.internal:3128", {
      cause: Object.assign(new Error("other side closed http://alice:s3cr3t@proxy.internal:3128"), {
        code: "UND_ERR_SOCKET",
      }),
    });

    const safe = toCredentialFreeError(original);

    expect(isStaleSocketError(safe)).toBe(true);
    expect(safe.cause.code).toBe("UND_ERR_SOCKET");
  });
});
