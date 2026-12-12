"use server";

import { NextResponse } from "next/server";
import { exec } from "child_process";
import { promisify } from "util";
import fs from "fs/promises";
import path from "path";
import os from "os";
import { buildDroidModelEntries, DroidSettingsError, editDroidSettings, is9RouterModelId, parseDroidSettings } from "./droidSettingsDocument";
import { readDroidSettingsFile, updateDroidSettingsFile } from "./droidSettingsFile";

const execAsync = promisify(exec);

const getDroidDir = () => path.join(os.homedir(), ".factory");
const getDroidSettingsPath = () => path.join(getDroidDir(), "settings.json");

// Check if droid CLI is installed (via which/where or config file exists)
const checkDroidInstalled = async () => {
  try {
    const isWindows = os.platform() === "win32";
    const command = isWindows ? "where droid" : "which droid";
    const env = isWindows
      ? { ...process.env, PATH: `${process.env.APPDATA}\\npm;${process.env.PATH}` }
      : process.env;
    await execAsync(command, { windowsHide: true, env });
    return true;
  } catch {
    try {
      await fs.access(getDroidSettingsPath());
      return true;
    } catch {
      return false;
    }
  }
};

// Read current settings.json
const readSettings = async () => {
  try {
    const file = await readDroidSettingsFile(getDroidSettingsPath());
    return file ? parseDroidSettings(file.text) : null;
  } catch {
    // Keep the installed-status response independent of a readable config.
    return null;
  }
};

// Check if settings has 9Router customModels
const has9RouterConfig = (settings) => {
  if (!settings || !settings.customModels) return false;
  return settings.customModels.some(m => is9RouterModelId(m.id));
};

function writeFailure(error, operation) {
  if (error instanceof DroidSettingsError) {
    return NextResponse.json({ error: error.message }, { status: 409 });
  }
  console.error(`Error during Droid settings ${operation}:`, error.code || error.name);
  return NextResponse.json({ error: `Failed to ${operation} droid settings` }, { status: 500 });
}

// GET - Check droid CLI and read current settings
export async function GET() {
  try {
    const isInstalled = await checkDroidInstalled();
    
    if (!isInstalled) {
      return NextResponse.json({
        installed: false,
        settings: null,
        message: "Factory Droid CLI is not installed",
      });
    }

    const settings = await readSettings();

    return NextResponse.json({
      installed: true,
      settings,
      has9Router: has9RouterConfig(settings),
      settingsPath: getDroidSettingsPath(),
    });
  } catch (error) {
    console.log("Error checking droid settings:", error);
    return NextResponse.json({ error: "Failed to check droid settings" }, { status: 500 });
  }
}

// POST - Update 9Router customModels (merge with existing settings)
// Accepts either `model` (string, legacy single-model) or `models` (array of strings, multi-model)
// Also accepts `activeModel` to set which model is active/primary
export async function POST(request) {
  try {
    const input = await request.json();
    const selection = input && buildDroidModelEntries(input);
    if (!selection) {
      return NextResponse.json({ error: "baseUrl and at least one model are required" }, { status: 400 });
    }

    const settingsPath = getDroidSettingsPath();
    await updateDroidSettingsFile(settingsPath, (text) =>
      editDroidSettings(text ?? "{}", selection.entries, selection.promoteFirst)
    );

    return NextResponse.json({
      success: true,
      message: "Factory Droid settings applied successfully!",
      settingsPath,
    });
  } catch (error) {
    return writeFailure(error, "update");
  }
}

// DELETE - Remove 9Router customModels only (keep other settings)
export async function DELETE() {
  try {
    const { existed } = await updateDroidSettingsFile(getDroidSettingsPath(), (text) =>
      text === null ? null : editDroidSettings(text)
    );

    return NextResponse.json({
      success: true,
      message: existed ? "9Router settings removed successfully" : "No settings file to reset",
    });
  } catch (error) {
    return writeFailure(error, "reset");
  }
}