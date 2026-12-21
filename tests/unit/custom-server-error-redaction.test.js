import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const CUSTOM_SERVER_PATH = fileURLToPath(new URL("../../custom-server.js", import.meta.url));

describe("custom-server error logging", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.DISABLE_BACKGROUND_TOKEN_REFRESH;
  });

  it("logs only the diagnostic category when an h2c downgrade handler throws a credential-bearing error", async () => {
    process.env.DISABLE_BACKGROUND_TOKEN_REFRESH = "1";
    const originalCreateServer = http.createServer;
    delete require.cache[CUSTOM_SERVER_PATH];
    require(CUSTOM_SERVER_PATH);

    const secretError = Object.assign(
      new Error("upgrade failed via http://alice:s3cr3t@proxy.internal:3128", {
        cause: new Error("dial http://alice:s3cr3t@proxy.internal:3128 refused"),
      }),
      { code: "ECONNREFUSED" },
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const server = http.createServer(async () => {
      throw secretError;
    });
    server.on("upgrade", () => {});

    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const port = server.address().port;
      const errorLogged = new Promise((resolve) => {
        errorSpy.mockImplementation((...args) => resolve(args.map(String).join(" ")));
      });

      await new Promise((resolve, reject) => {
        const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
          socket.write([
            "POST /v1/chat/completions HTTP/1.1",
            `Host: 127.0.0.1:${port}`,
            "Connection: Upgrade, HTTP2-Settings",
            "Upgrade: h2c",
            "HTTP2-Settings: AAEAAEAAAAIAAAAAAAMAAAAAAAQBAAAAAAUAAEAAAAYABgAA",
            "Content-Length: 0",
            "",
            "",
          ].join("\r\n"));
        });
        socket.setTimeout(2_000, () => {
          socket.destroy();
          reject(new Error("h2c upgrade timed out"));
        });
        socket.on("error", () => {});
        socket.on("close", resolve);
        socket.resume();
      });

      const logged = await errorLogged;
      expect(logged).toContain("Failed to downgrade h2c request");
      expect(logged).toContain("ECONNREFUSED");
      expect(logged).not.toMatch(/alice|s3cr3t|proxy\.internal/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      http.createServer = originalCreateServer;
    }
  });

  it("routes every custom-server console.error call site through describeErrorCategory without raw messages", () => {
    const source = fs.readFileSync(CUSTOM_SERVER_PATH, "utf-8");
    const errorCalls = source.match(/console\.error\([^\n]+\)/g) ?? [];
    expect(errorCalls.length).toBeGreaterThanOrEqual(3);
    for (const call of errorCalls) {
      expect(call).toMatch(/^console\.error\("[^"]+", describeErrorCategory\(/);
      expect(call).not.toContain(".message");
    }
  });
});
