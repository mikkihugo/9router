import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MUSE_CLI_CONFIG } from "open-sse/config/runtimeConfig.js";
import { getWritableDataDir } from "open-sse/utils/writableDataDir.js";
import { buildMuseCliChildEnv } from "open-sse/services/museCliHost.js";

// Meta's documented one-line installer (https://dev.meta.ai/docs/muse-code). The command is a
// constant: no request field ever reaches the shell.
const INSTALLER_COMMAND = "curl -fsSL https://dev.meta.ai/install.sh | bash";
const DEVICE_URL_RE = /https:\/\/auth\.meta\.com\/oauth\/device\/\S*/;
const DEVICE_CODE_RE = /^\s*([A-Z0-9]{4}-[A-Z0-9]{4})\s*$/m;
const ANSI_RE = /\x1b\[[0-9;]*m/g;

const state = { action: null, child: null, exitCode: null };

function binDir() {
  return path.join(os.homedir(), ".local", "bin");
}

export function museLauncherPath() {
  return MUSE_CLI_CONFIG.binary || path.join(binDir(), "muse");
}

function credentialPath() {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "muse", "auth.json");
}

function logPath() {
  const dir = path.join(getWritableDataDir(), "muse-cli");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "manage.log");
}

function readLog() {
  try {
    return fs.readFileSync(logPath(), "utf8").replace(ANSI_RE, "");
  } catch {
    return "";
  }
}

export function getMuseCliLogTail(maxLines = 20) {
  return readLog().split("\n").filter(Boolean).slice(-maxLines).join("\n");
}

function isSignedIn() {
  try {
    const data = JSON.parse(fs.readFileSync(credentialPath(), "utf8"));
    return Object.keys(data?.providers || {}).length > 0;
  } catch {
    return false;
  }
}

function launcherVersion(launcher) {
  if (!fs.existsSync(launcher)) return null;
  const run = spawnSync(launcher, ["--version"], {
    env: buildMuseCliChildEnv(process.env),
    encoding: "utf8",
    timeout: 15000,
  });
  const line = `${run.stdout || ""}`.replace(ANSI_RE, "").trim().split("\n").pop();
  return run.status === 0 && line ? line : null;
}

function sdkVersion() {
  try {
    const pkg = path.join(process.cwd(), "node_modules", "@muse-code", "sdk", "package.json");
    return JSON.parse(fs.readFileSync(pkg, "utf8")).version || null;
  } catch {
    return null;
  }
}

function pendingLogin() {
  if (state.action !== "login") return null;
  const log = readLog();
  const url = log.match(DEVICE_URL_RE)?.[0] || null;
  const code = log.match(DEVICE_CODE_RE)?.[1] || null;
  return url || code ? { url, code } : null;
}

export function getMuseCliStatus() {
  const launcher = museLauncherPath();
  const version = launcherVersion(launcher);
  return {
    installed: Boolean(version),
    launcher,
    version,
    signedIn: isSignedIn(),
    sdkVersion: sdkVersion(),
    running: state.action,
    lastExitCode: state.exitCode,
    login: pendingLogin(),
  };
}

function busyError() {
  const err = new Error(`Another Muse CLI action is running: ${state.action}`);
  err.code = "BUSY";
  return err;
}

function runAction(action, command, args) {
  if (state.action) throw busyError();
  fs.writeFileSync(logPath(), "");
  const out = fs.openSync(logPath(), "a");
  const child = spawn(command, args, {
    env: buildMuseCliChildEnv(process.env),
    stdio: ["ignore", out, out],
    cwd: os.homedir(),
  });
  fs.closeSync(out);
  state.action = action;
  state.child = child;
  state.exitCode = null;
  return new Promise((resolve) => {
    const finish = (code) => {
      state.action = null;
      state.child = null;
      state.exitCode = code;
      resolve({ action, exitCode: code });
    };
    child.on("error", (error) => {
      fs.appendFileSync(logPath(), `\n${error.message}\n`);
      finish(-1);
    });
    child.on("exit", (code) => finish(code ?? -1));
  });
}

function requireInstalled() {
  const launcher = museLauncherPath();
  if (!fs.existsSync(launcher)) {
    const err = new Error("Muse Code CLI is not installed");
    err.code = "NOT_INSTALLED";
    throw err;
  }
  return launcher;
}

export function installMuseCli() {
  return runAction("install", "bash", ["-c", INSTALLER_COMMAND]);
}

// Sign-in waits for the user to approve the device code in a browser, so it is started and left
// running; callers poll getMuseCliStatus().login for the link and code.
export function startMuseCliLogin() {
  const launcher = requireInstalled();
  runAction("login", launcher, ["login"]);
  return { started: true };
}

export function logoutMuseCli() {
  return runAction("logout", requireInstalled(), ["logout"]);
}

export function cancelMuseCliAction() {
  state.child?.kill("SIGTERM");
  return { cancelled: Boolean(state.child) };
}

export function uninstallMuseCli() {
  if (state.action) throw busyError();
  const launcher = museLauncherPath();
  const dir = path.dirname(launcher);
  const removed = [];
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const full = path.join(dir, name);
    if (full === launcher || name.startsWith("muse-bin-")) {
      fs.rmSync(full, { force: true });
      removed.push(full);
    }
  }
  return { removed };
}
