import fs, { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseJSONC } from "confbox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DELETE, GET, POST } from "../../src/app/api/cli-tools/droid-settings/route.js";

const baseUrl = "https://gateway.example.test";
const alpha = "example-alpha";
const beta = "example-beta";
const otherModel = { id: "custom:other", model: "existing", index: 51, settings: { keep: true } };

let home;
let file;
let homedir;

function apply(input = {}) {
  return POST(new Request("http://localhost/api/cli-tools/droid-settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ baseUrl, apiKey: "${FIXTURE_API_KEY}", models: [alpha, beta], ...input }),
  }));
}

async function seed(text) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, { mode: 0o600 });
}

const read = () => readFile(file, "utf8");
function parseSettings(text) {
  const errors = [];
  const settings = parseJSONC(text, { errors, allowTrailingComma: true });
  expect(errors).toEqual([]);
  return settings;
}

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "9router-droid-settings-"));
  file = path.join(home, ".factory", "settings.json");
  homedir = vi.spyOn(os, "homedir").mockReturnValue(home);
});

afterEach(async () => {
  homedir.mockRestore();
  await rm(home, { recursive: true, force: true });
});

describe("personal Droid settings", () => {
  it("applies to JSONC without discarding policy, unrelated models, or text outside the array", async () => {
    const unrelated = `// Keep this comment and the exact unrelated setting.\n  "preferences": { "label": "literal,}", "serial": 9007199254740993 },`;
    await seed(`{\n  ${unrelated}
  "sessionDefaultSettings": { "model": "custom:other" },
  "customModels": [
    ${JSON.stringify(otherModel)},
    { "id": "custom:9Router-0", "model": "old" },
  ],
}\n`);

    expect((await apply({ activeModel: beta })).status).toBe(200);
    const result = await read();
    expect(result).toContain(unrelated);
    expect(parseSettings(result)).toMatchObject({
      sessionDefaultSettings: { model: "custom:other" },
      customModels: [
        { model: beta, id: "custom:9Router-1", index: 0 },
        otherModel,
        { model: alpha, id: "custom:9Router-0", index: 1 },
      ],
    });
    const status = await (await GET()).json();
    expect(status.installed).toBe(true);
    expect(status.has9Router).toBe(true);
    expect(status.settings.preferences.label).toBe("literal,}");
  });

  it("promotes the requested new model without changing other models' order or indexes", async () => {
    const nextOther = { id: "custom:second", model: "existing-second", index: 72 };
    await seed(JSON.stringify({ customModels: [otherModel, nextOther] }));

    expect((await apply({ activeModel: beta })).status).toBe(200);
    expect(parseSettings(await read()).customModels.map(({ id, model, index }) => [id, model, index])).toEqual([
      ["custom:9Router-1", beta, 0],
      [otherModel.id, otherModel.model, 51],
      [nextOther.id, nextOther.model, 72],
      ["custom:9Router-0", alpha, 1],
    ]);
  });

  it("does not promote a model when activeModel is empty", async () => {
    await seed(JSON.stringify({ customModels: [otherModel] }));
    expect((await apply({ activeModel: "" })).status).toBe(200);
    const { customModels } = parseSettings(await read());
    expect(customModels[0]).toEqual(otherModel);
    expect(customModels.slice(1).map(({ model, index }) => [model, index])).toEqual([[alpha, 0], [beta, 1]]);
  });

  it.each([
    '{ "preferences": {"unrelated": true}, "customModels": [',
    '{"preferences":true} trailing content',
    "[]",
    "null",
    '{"customModels":null}',
    '{"customModels":[null]}',
    '{"customModels":[],"customModels":[{"id":"custom:other"}]}',
    '{"customModels":[{"id":"custom:9Router-0","id":"custom:other"}]}',
  ])("rejects an invalid or ambiguous existing file without writing it (%s)", async (original) => {
    await seed(original);
    const res = await apply();
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/not changed/i);
    expect(await read()).toBe(original);
  });

  it("does not remove previous entries when there are no valid requested model IDs", async () => {
    const original = JSON.stringify({ customModels: [{ id: "custom:9Router-0", model: alpha }] });
    await seed(original);
    expect((await apply({ models: [null, 12, ""] })).status).toBe(400);
    expect(await read()).toBe(original);
  });

  it("creates a fresh config for the legacy single model caller", async () => {
    const res = await apply({ models: undefined, model: alpha });
    expect(res.status).toBe(200);
    expect(parseSettings(await read()).customModels).toMatchObject([
      { model: alpha, id: "custom:9Router-0", index: 0, baseUrl: `${baseUrl}/v1`, provider: "openai" },
    ]);
    if (process.platform !== "win32") expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  });

  it("adds a missing customModels property without discarding JSONC preferences", async () => {
    const note = '"preferences": {"marker": "keep,}"},';
    await seed(`{\n  // Existing preferences\n  ${note}\n}\n`);
    expect((await apply({ models: [alpha] })).status).toBe(200);
    expect(await read()).toContain("// Existing preferences");
    expect(parseSettings(await read()).preferences).toEqual({ marker: "keep,}" });
  });

  it("retains the comment before an untouched model inside the array", async () => {
    const exact = '{"id":"custom:other","serial":9007199254740993,"index":51}';
    await seed(`{
  "customModels": [
    { "id": "custom:9Router-0" },
    // User model, do not remove this note.
    ${exact},
  ],
}\n`);
    expect((await apply({ models: [alpha] })).status).toBe(200);
    expect((await DELETE()).status).toBe(200);
    const result = await read();
    expect(result).toContain("// User model, do not remove this note.");
    expect(result).toMatch(/"serial":\s*9007199254740993/);
    expect(parseSettings(result).customModels.map(({ id, index }) => [id, index])).toEqual([["custom:other", 51]]);
  });

  it("leaves the old bytes in place if replacing the settings file fails", async () => {
    const original = JSON.stringify({ customModels: [otherModel] });
    await seed(original);
    const rename = vi.spyOn(fs, "rename").mockRejectedValueOnce(Object.assign(new Error("fixture I/O failure"), { code: "EIO" }));
    try {
      expect((await apply()).status).toBe(500);
      expect(await read()).toBe(original);
      expect(await fs.readdir(path.dirname(file))).toEqual(["settings.json"]);
    } finally {
      rename.mockRestore();
    }
  });

  it("refuses to overwrite a file changed while the replacement was staged", async () => {
    const external = '{"preferences":{"editedElsewhere":true}}';
    await seed('{"preferences":{"previous":true}}');
    const stage = vi.spyOn(fs, "writeFile").mockImplementationOnce(async (...args) => {
      await writeFile(...args);
      if (args[0] !== file) await writeFile(file, external);
    });
    try {
      expect((await apply()).status).toBe(409);
      expect(await read()).toBe(external);
    } finally {
      stage.mockRestore();
    }
  });

  it.skipIf(process.platform === "win32")("keeps a settings symlink and the target's mode", async () => {
    const target = path.join(home, "linked-settings.json");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(target, '{"preferences":{"keep":true}}', { mode: 0o640 });
    await fs.chmod(target, 0o640);
    await fs.symlink(target, file);
    expect((await apply({ models: [alpha] })).status).toBe(200);
    expect(await fs.readlink(file)).toBe(target);
    expect((await fs.stat(target)).mode & 0o777).toBe(0o640);
    expect(parseSettings(await read()).preferences.keep).toBe(true);
  });

  it("serializes overlapping Apply calls and then resets without losing unrelated entries", async () => {
    await seed(JSON.stringify({ customModels: [otherModel] }));
    const first = apply({ models: [alpha] });
    const second = apply({ models: [beta] });
    const responses = await Promise.all([first, second]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(parseSettings(await read()).customModels).toMatchObject([{ model: beta }, otherModel]);
    expect((await DELETE()).status).toBe(200);
    expect(parseSettings(await read()).customModels).toEqual([otherModel]);
  });

  it("can apply, apply again, and reset a JSONC file without changing unrelated settings", async () => {
    const note = '"preferences": {"marker": "do not change,}"},';
    await seed(`{\n  // User settings\n  ${note}\n  "customModels": [${JSON.stringify(otherModel)},],\n}\n`);
    expect((await apply({ models: [alpha] })).status).toBe(200);
    expect((await apply({ models: [beta] })).status).toBe(200);
    expect(parseSettings(await read()).customModels.map(({ model }) => model)).toEqual([beta, otherModel.model]);
    expect((await DELETE()).status).toBe(200);
    const result = await read();
    expect(result).toContain(note);
    expect(parseSettings(result).customModels).toEqual([otherModel]);
  });

  it("reset removes an empty 9Router model list and retains unrelated keys", async () => {
    await seed('{\n  // Keep the flag\n  "flag": true,\n  "customModels": [{"id":"custom:9Router-0"}],\n}\n');
    expect((await DELETE()).status).toBe(200);
    const result = await read();
    expect(result).toContain("// Keep the flag");
    expect(parseSettings(result)).toEqual({ flag: true });
  });
});
