import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import REGISTRY from "../../open-sse/providers/registry/index.js";
import { PROVIDERS, PROVIDER_MODELS } from "../../open-sse/providers/index.js";

const REGISTRY_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../open-sse/providers/registry",
);
const INDEX_SOURCE = readFileSync(join(REGISTRY_DIR, "index.js"), "utf8");

const ACTIVE_IMPORT = /^import (p[A-Za-z0-9_]+) from "\.\/([^"]+\.js)";$/gm;
const DISABLED_IMPORT = /^\/\/ import (p[A-Za-z0-9_]+) from "\.\/([^"]+\.js)";$/gm;
const EXPORTED_ENTRY = /^ {2}(p[A-Za-z0-9_]+),$/gm;

function collect(regex) {
  const found = [];
  for (const match of INDEX_SOURCE.matchAll(regex)) {
    found.push({ id: match[1], file: match[2] });
  }
  return found;
}

const registryFiles = readdirSync(REGISTRY_DIR)
  .filter((file) => file.endsWith(".js") && file !== "index.js")
  .sort();
const activeImports = collect(ACTIVE_IMPORT);
const disabledImports = collect(DISABLED_IMPORT);
const exportedIds = collect(EXPORTED_ENTRY).map((entry) => entry.id);

describe("provider registry index covers every registry file", () => {
  it("lists every registry file as imported or explicitly disabled", () => {
    const listed = new Set([
      ...activeImports.map((entry) => entry.file),
      ...disabledImports.map((entry) => entry.file),
    ]);
    const unlisted = registryFiles.filter((file) => !listed.has(file));

    expect(unlisted).toEqual([]);
  });

  it("imports no registry file that does not exist", () => {
    const missing = activeImports
      .map((entry) => entry.file)
      .filter((file) => !registryFiles.includes(file));

    expect(missing).toEqual([]);
  });

  it("exports exactly the providers it imports", () => {
    const activeIds = activeImports.map((entry) => entry.id);

    expect([...exportedIds].sort()).toEqual([...activeIds].sort());
  });

  it("registers the ChatGPT plan provider", () => {
    const chatgpt = REGISTRY.find((entry) => entry?.id === "chatgpt");

    expect(chatgpt).toBeDefined();
  });

  it("routes the ChatGPT plan provider through its transport", () => {
    expect(PROVIDERS.chatgpt).toBeDefined();
  });

  it("lists ChatGPT plan models in the provider model catalog", () => {
    expect(PROVIDER_MODELS.cgt.length).toBeGreaterThan(0);
  });
});
