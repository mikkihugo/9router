import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import {
  redactUrlCredentials,
  toCredentialFreeError,
} from "../../open-sse/utils/describeFailure.js";
import { formatProviderError } from "../../open-sse/utils/error.js";
import { isStaleSocketError } from "../../open-sse/utils/proxyFetch.js";

const REDOS_BUDGET_MS = 50;

// Best of several runs so a descheduled tick on a loaded host cannot fail a
// linear-time assertion; the minimum still has to fit the budget.
function measureBestMs(redact, input, runs = 5) {
  redact(input);
  let best = Infinity;
  for (let index = 0; index < runs; index++) {
    const startedAt = performance.now();
    redact(input);
    const elapsedMs = performance.now() - startedAt;
    if (elapsedMs < best) best = elapsedMs;
  }
  return best;
}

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
      const redacted = redactUrlCredentials(input);
      const elapsedMs = measureBestMs(redactUrlCredentials, input);
      expect(elapsedMs, `${label} took ${elapsedMs.toFixed(2)} ms`).toBeLessThan(REDOS_BUDGET_MS);
      expect(redacted, label).not.toContain("user:pass");
    }
  });

  it("redacts 140 KB scheme-ish inputs without a separator within the time budget", { timeout: 20000 }, () => {
    const inputs = [
      ["repeated dot suffix with @", "a.".repeat(70000) + "@"],
      ["repeated dash suffix with @", "a-".repeat(70000) + "@"],
      ["mixed scheme-ish suffix", "a.b-".repeat(35000)],
      ["many URLs in one token", "http://a:b@h1,".repeat(10000)],
      ["many @ without a colon", "a@".repeat(70000)],
    ];

    for (const [label, input] of inputs) {
      expect(input.length, label).toBeGreaterThanOrEqual(140000);
      const redacted = redactUrlCredentials(input);
      const elapsedMs = measureBestMs(redactUrlCredentials, input);
      expect(elapsedMs, `${label} took ${elapsedMs.toFixed(2)} ms`).toBeLessThan(REDOS_BUDGET_MS);
      expect(redacted, label).not.toContain("a:b");
    }
  });

  it("stays linear when many schemes without @ precede one distant @", { timeout: 120000 }, () => {
    const shapes = [
      ["host:port", "http://h:80/", "@"],
      ["host", "http://h/", "@"],
      ["query", "http://?", "@"],
      ["multi-slash password", "http://u:a/b/c/", "@"],
      ["query after multi-slash", "http://u:a/b/", "?@"],
      ["hash after multi-slash", "http://u:a/b/", "#@"],
      ["query after password slash", "http://u:p/", "?@"],
    ];
    for (const [label, chunk, suffix] of shapes) {
      const small = `${chunk.repeat(Math.ceil((240 * 1024) / chunk.length))}${suffix}`;
      const large = `${chunk.repeat(Math.ceil((480 * 1024) / chunk.length))}${suffix}`;
      expect(small.length, label).toBeGreaterThanOrEqual(240 * 1024);
      expect(large.length, label).toBeGreaterThanOrEqual(480 * 1024);
      const smallMs = measureBestMs(redactUrlCredentials, small);
      const largeMs = measureBestMs(redactUrlCredentials, large);
      expect(largeMs, `${label} 480 KB took ${largeMs.toFixed(2)} ms`).toBeLessThan(250);
      expect(largeMs, `${label} grew ${smallMs.toFixed(2)} -> ${largeMs.toFixed(2)} ms`).toBeLessThan(3 * smallMs + 10);
    }
  });

  it("stays linear across adversarial fragment combinations", { timeout: 120000 }, () => {
    const combinations = [
      ["http://", "u:", "a/", "b@", "?", "#", ":80/", "x.", "-", "@"],
      ["http://", "u:", "a/", "a/", "a/", "@"],
      ["u:", "a/", "b@", "?", "#", ":80/"],
      ["http://", ":80/", "u:", "a/", "@"],
      ["x.", "-", "@", "http://", "u:", "a/"],
      ["http://", "u:", "a/", "b@", "@", "?", "#"],
    ];
    for (const [index, combination] of combinations.entries()) {
      const chunk = combination.join("");
      const input = chunk.repeat(Math.ceil((480 * 1024) / chunk.length));
      expect(input.length, `combination ${index}`).toBeGreaterThanOrEqual(480 * 1024);
      const elapsedMs = measureBestMs(redactUrlCredentials, input);
      expect(elapsedMs, `combination ${index} took ${elapsedMs.toFixed(2)} ms`).toBeLessThan(250);
    }
  });

  it("still redacts credentials inside a 140 KB token containing @", () => {
    const input = `via http://alice:s3cr3t@${"h".repeat(139980)}:3128 refused`;
    const redacted = redactUrlCredentials(input);
    const elapsedMs = measureBestMs(redactUrlCredentials, input);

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

  it("keeps the host when a port precedes an @ in the path or query", () => {
    expect(redactUrlCredentials("https://api.example.com:8443/v1/a@b")).toBe("https://api.example.com:8443/v1/a@b");
    expect(redactUrlCredentials("https://api.example.com:8443?v=1@a")).toBe("https://api.example.com:8443?v=1@a");
    expect(redactUrlCredentials("http://u:p@[::1]:3128/x")).toBe("http://***@[::1]:3128/x");
  });

  it("redacts passwords with two or more raw slashes", () => {
    expect(redactUrlCredentials("http://u:a/b/c@h/x")).toBe("http://***@h/x");
    expect(redactUrlCredentials("http://u:p//x@h")).toBe("http://***@h");
    expect(redactUrlCredentials("http://u:p/ss/@h")).toBe("http://***@h");
  });

  it("keeps a port or colon-less segment before the first slash", () => {
    expect(redactUrlCredentials("http://h:8443/x@y")).toBe("http://h:8443/x@y");
    expect(redactUrlCredentials("http://h:80/a:b@c")).toBe("http://h:80/a:b@c");
    expect(redactUrlCredentials("http://h/a:b@c")).toBe("http://h/a:b@c");
    expect(redactUrlCredentials("https://api.example.com/v1?tag=a@b")).toBe("https://api.example.com/v1?tag=a@b");
  });

  it("leaves a raw ? or # inside a password visible (RFC 3986 requires encoding)", () => {
    expect(redactUrlCredentials("http://u:p?x@h")).toBe("http://u:p?x@h");
    expect(redactUrlCredentials("http://u:p#x@h")).toBe("http://u:p#x@h");
    expect(redactUrlCredentials("http://u:p%3Fx@h")).toBe("http://***@h");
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

  it("redacts every URL in a whitespace-free token", () => {
    expect(redactUrlCredentials("http://a:b@h1,http://c:d@h2")).toBe("http://***@h1,http://***@h2");
    expect(redactUrlCredentials('{"a":"http://u:p@h","b":"http://x:y@h2"}')).toBe('{"a":"http://***@h","b":"http://***@h2"}');
    expect(redactUrlCredentials("a:b@c,d:e@f")).toBe("***@c,***@f");
    expect(redactUrlCredentials("http://a:b@h1,http://c:d@h2,http://e:f@h3")).toBe("http://***@h1,http://***@h2,http://***@h3");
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

  it("survives a self-referential cause without throwing and keeps code", () => {
    const cyclic = Object.assign(new Error("proxy refused"), { code: "ECONNREFUSED" });
    cyclic.cause = cyclic;

    const safe = toCredentialFreeError(cyclic);

    expect(safe.code).toBe("ECONNREFUSED");
    expect(safe.message).toBe("proxy refused");
  });

  it("bounds a pathologically long cause chain", () => {
    let error = Object.assign(new Error("root"), { code: "E_ROOT" });
    for (let index = 0; index < 20; index++) {
      error = Object.assign(new Error(`level ${index}`), { code: `E${index}`, cause: error });
    }

    let depth = 0;
    let current = toCredentialFreeError(error);
    while (current.cause) {
      depth++;
      current = current.cause;
    }

    expect(depth).toBe(5);
  });
});

describe("redactUrlCredentials token length cap", () => {
  // Keep in sync with MAX_REDACTION_TOKEN_LENGTH in open-sse/utils/describeFailure.js.
  const TOKEN_CAP = 1024 * 1024;

  it("replaces an oversized token without leaking credentials or scanning it", () => {
    const secret = "alice:s3cr3t-proxy-pass";
    const token = `http://${secret}@${"h".repeat(2 * 1024 * 1024)}`;
    expect(token.length).toBeGreaterThan(TOKEN_CAP);
    const input = `via ${token} refused`;

    const redacted = redactUrlCredentials(input);
    const elapsedMs = measureBestMs(redactUrlCredentials, input);

    expect(elapsedMs).toBeLessThan(50);
    expect(redacted).not.toContain("alice");
    expect(redacted).not.toContain("s3cr3t-proxy-pass");
    expect(redacted).toContain("[redacted: oversized token");
    expect(redacted).toContain("refused");
    expect(redacted.length).toBeLessThan(200);
  });

  it("still scans a token at the cap", () => {
    const secret = "alice:s3cr3t-at-cap";
    const host = "h".repeat(TOKEN_CAP - `http://${secret}@`.length);
    const token = `http://${secret}@${host}`;
    expect(token.length).toBe(TOKEN_CAP);

    const redacted = redactUrlCredentials(`via ${token} refused`);

    expect(redacted).toBe(`via http://***@${host} refused`);
  });
});

describe("redactUrlCredentials message length cap", () => {
  // Keep in sync with MAX_REDACTION_MESSAGE_LENGTH in open-sse/utils/describeFailure.js.
  const MESSAGE_CAP = 4 * 1024 * 1024;

  it("replaces an oversized message without leaking credentials or splitting it", () => {
    const secret = "alice:s3cr3t-message-pass";
    const chunk = `x:y@${secret} `;
    const input = chunk.repeat(Math.ceil((10 * 1024 * 1024) / chunk.length));
    expect(input.length).toBeGreaterThan(MESSAGE_CAP);

    const redacted = redactUrlCredentials(input);
    const elapsedMs = measureBestMs(redactUrlCredentials, input);

    expect(elapsedMs).toBeLessThan(50);
    expect(redacted).not.toContain("alice");
    expect(redacted).not.toContain("s3cr3t-message-pass");
    expect(redacted).toBe(`[redacted: oversized message ${input.length} chars]`);
  });

  it("still processes a message at the cap (message boundary is >, not >=)", () => {
    const secret = "alice:s3cr3t-at-cap";
    const host = "h".repeat(MESSAGE_CAP - `via http://${secret}@`.length - " refused".length);
    const input = `via http://${secret}@${host} refused`;
    expect(input.length).toBe(MESSAGE_CAP);

    const redacted = redactUrlCredentials(input);

    expect(redacted).not.toContain("[redacted: oversized message");
    expect(redacted).toContain("[redacted: oversized token");
    expect(redacted).not.toContain("alice");
    expect(redacted).toContain("refused");
  });

  it("passes a message without @ through the single includes check", () => {
    const input = "nothing-to-redact ".repeat(1000);
    expect(redactUrlCredentials(input)).toBe(input);
  });
});
