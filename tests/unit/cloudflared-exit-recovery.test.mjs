import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

async function createHarness() {
  let source = fs.readFileSync(new URL("../../src/lib/tunnel/cloudflare/cloudflared.js", import.meta.url), "utf8");
  source = source.replace(/^import .*;\n/gm, "").replaceAll("export ", "");
  source = source.replaceAll('const binaryPath = await ensureCloudflared();', 'const binaryPath = "mock-cloudflared";');
  const children = [];
  const spawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 987654;
    child.kill = () => {};
    children.push(child);
    return child;
  };
  const fsMock = { mkdtempSync: () => "/virtual/config", writeFileSync() {}, rmSync() {} };
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const load = new AsyncFunction("fs", "path", "os", "https", "execSync", "spawn", "savePid", "loadPid", "clearPid", "DATA_DIR", source + "\nreturn { killCloudflared, spawnQuickTunnel, setUnexpectedExitHandler };");
  const api = await load(fsMock, path, os, {}, () => {}, spawn, () => {}, () => null, () => {}, "/virtual");
  return { api, children };
}

async function start(api, children) {
  const pending = api.spawnQuickTunnel(20128);
  await Promise.resolve();
  const child = children.at(-1);
  child.stderr.emit("data", Buffer.from("https://example-test.trycloudflare.com"));
  await pending;
  return child;
}

test("an empty stop does not suppress the next unexpected exit", async () => {
  const { api, children } = await createHarness();
  let callbacks = 0;
  api.setUnexpectedExitHandler(() => callbacks++);
  api.killCloudflared(20128);
  const child = await start(api, children);
  child.emit("exit", 1, null);
  assert.equal(callbacks, 1);
});

test("an intentional stop suppresses only that child's exit", async () => {
  const { api, children } = await createHarness();
  let callbacks = 0;
  api.setUnexpectedExitHandler(() => callbacks++);
  const oldChild = await start(api, children);
  api.killCloudflared(20128);
  const newChild = await start(api, children);
  newChild.emit("exit", 1, null);
  assert.equal(callbacks, 1);
  oldChild.emit("exit", 0, "SIGTERM");
  assert.equal(callbacks, 1);
});
