import { describe, expect, it, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";

import { resolveSystemChromeExecutable } from "../../open-sse/executors/browserExecutableCheck.js";

describe("resolveSystemChromeExecutable", () => {
  const savedEnv = { ...process.env };
  const tempDirs = [];

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
    while (tempDirs.length) {
      rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  it("prefers PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH when set and present", () => {
    const dir = mkdtempSync(join(tmpdir(), "9router-chrome-env-"));
    tempDirs.push(dir);
    const bin = join(dir, "chromium");
    writeFileSync(bin, "");

    delete process.env.NINEROUTER_BROWSER_BIN;
    delete process.env.CHROME_PATH;
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = bin;

    expect(resolveSystemChromeExecutable()).toBe(bin);
  });

  it("discovers chromium on PATH (e.g. NixOS ~/.nix-profile/bin or /run/current-system/sw/bin)", () => {
    const dir = mkdtempSync(join(tmpdir(), "9router-chrome-path-"));
    tempDirs.push(dir);
    const bin = join(dir, "chromium");
    writeFileSync(bin, "");

    delete process.env.NINEROUTER_BROWSER_BIN;
    delete process.env.CHROME_PATH;
    delete process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    delete process.env.CHROMIUM_EXECUTABLE_PATH;
    process.env.PATH = `${dir}${delimiter}${process.env.PATH || ""}`;

    const resolved = resolveSystemChromeExecutable();
    expect(resolved).toBe(bin);
  });
});
