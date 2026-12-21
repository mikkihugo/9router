import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-cli-manage-"));
const launcher = path.join(binDir, "muse");

beforeAll(() => {
  vi.stubEnv("MUSE_CLI_BIN", launcher);
});

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(binDir, { recursive: true, force: true });
});

describe("uninstallMuseCli", () => {
  it("removes only the launcher and its muse-bin runtimes", async () => {
    for (const name of ["muse", "muse-bin-1.5.1-R11278.1", "muse-bin-1.4.28", "opencode", "musefile"]) {
      fs.writeFileSync(path.join(binDir, name), "");
    }
    const { uninstallMuseCli } = await import("../../src/lib/museCli/manage.js");

    const { removed } = uninstallMuseCli();

    expect(removed.map((p) => path.basename(p)).sort()).toEqual(["muse", "muse-bin-1.4.28", "muse-bin-1.5.1-R11278.1"]);
    expect(fs.readdirSync(binDir).sort()).toEqual(["musefile", "opencode"]);
  });
});
