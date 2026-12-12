import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { DroidSettingsError } from "./droidSettingsDocument";

const SECRET_MODE = 0o600;
let pendingWrite = Promise.resolve();

export async function readDroidSettingsFile(file) {
  const link = await fs.lstat(file).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!link) return null;

  const target = link.isSymbolicLink() ? await fs.realpath(file) : file;
  const stat = link.isSymbolicLink() ? await fs.stat(target) : link;
  if (!stat.isFile()) {
    throw new DroidSettingsError("Droid settings is not a regular file. It was not changed.");
  }
  return { target, stat, text: await fs.readFile(target, "utf8") };
}

function settingsConflict() {
  return new DroidSettingsError("Droid settings changed during the update. The file was not changed by 9Router.");
}

function isSameFile(before, after) {
  return after && before.target === after.target && before.text === after.text &&
    before.stat.ino === after.stat.ino && before.stat.dev === after.stat.dev &&
    before.stat.ctimeMs === after.stat.ctimeMs;
}

async function removeStagingPath(remove) {
  try {
    await remove();
  } catch (error) {
    if (error.code !== "ENOENT") console.error("Could not clean up Droid settings staging:", error.code);
  }
}

async function replaceDroidSettingsFile(file, before, text) {
  const target = before?.target ?? file;
  const parent = path.dirname(target);
  if (before) await fs.access(target, constants.W_OK);
  else await fs.mkdir(parent, { recursive: true, mode: 0o700 });

  const staging = await fs.mkdtemp(path.join(parent, ".9router-droid-settings-"));
  const temporary = path.join(staging, "settings.json");
  try {
    await fs.writeFile(temporary, text, { flag: "wx", mode: SECRET_MODE });
    if (before) {
      if (process.platform !== "win32") {
        const stat = await fs.stat(temporary);
        if (stat.uid !== before.stat.uid || stat.gid !== before.stat.gid) {
          await fs.chown(temporary, before.stat.uid, before.stat.gid);
        }
        await fs.chmod(temporary, before.stat.mode & 0o777);
      }
      if (!isSameFile(before, await readDroidSettingsFile(file))) throw settingsConflict();
      await fs.rename(temporary, target);
    } else {
      // Link a completed file without overwriting a path created after our read.
      try {
        await fs.link(temporary, target);
      } catch (error) {
        if (error.code === "EEXIST") throw settingsConflict();
        throw error;
      }
    }
  } finally {
    await removeStagingPath(() => fs.unlink(temporary));
    await removeStagingPath(() => fs.rmdir(staging));
  }
}

/** Serialize dashboard edits and commit a complete file only after validation. */
export function updateDroidSettingsFile(file, edit) {
  const write = pendingWrite.then(async () => {
    const before = await readDroidSettingsFile(file);
    const original = before?.text ?? null;
    const updated = edit(original);
    if (updated !== original) await replaceDroidSettingsFile(file, before, updated);
    return { existed: Boolean(before) };
  });
  // The caller handles failures; a refused request must not poison later writes.
  pendingWrite = write.catch(() => {});
  return write;
}
