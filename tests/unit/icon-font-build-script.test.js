import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const scriptPath = path.join(repoRoot, "scripts", "build-icon-font.mjs");
const packageJsonPath = path.join(repoRoot, "package.json");

const NODE_BUILTINS = new Set(builtinModules);

function readPackageJson() {
  return JSON.parse(readFileSync(packageJsonPath, "utf8"));
}

// Matches the specifier of `import ... from "x"` and of a bare `import "x"`,
// anchored to the start of a statement so a "from" inside a string literal
// is not mistaken for an import.
function collectBareImportSpecifiers(source) {
  const specifiers = new Set();
  const patterns = [
    /^\s*import\s+[^;\n]*?\bfrom\s+["']([^"']+)["']/gm,
    /^\s*import\s+["']([^"']+)["']/gm,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) specifiers.add(match[1]);
  }
  return [...specifiers];
}

// "fontverter" -> "fontverter", "@scope/pkg/sub" -> "@scope/pkg".
function packageNameOf(specifier) {
  const segments = specifier.split("/");
  return specifier.startsWith("@") ? segments.slice(0, 2).join("/") : segments[0];
}

// Only the sections npm and bun always install. An optional dependency may
// be absent from the tree, so a build script may not rely on one.
function alwaysInstalledDependencyNames(packageJson) {
  return new Set([
    ...Object.keys(packageJson.dependencies ?? {}),
    ...Object.keys(packageJson.devDependencies ?? {}),
  ]);
}

function thirdPartyImports(scriptSource) {
  return collectBareImportSpecifiers(scriptSource)
    .filter((specifier) => !specifier.startsWith(".") && !specifier.startsWith("/"))
    .filter((specifier) => !specifier.startsWith("node:"))
    .filter((specifier) => !NODE_BUILTINS.has(packageNameOf(specifier)))
    .map(packageNameOf)
    .sort();
}

// "node_modules/material-symbols/material-symbols-outlined.woff2" ->
// "material-symbols", the package that ships the file the script reads.
function providerPackageOfNodeModulesPath(nodeModulesPath) {
  const segments = nodeModulesPath.split("/").filter(Boolean);
  if (segments[0] !== "node_modules") return null;
  return packageNameOf(segments.slice(1).join("/"));
}

describe("icon font build script dependencies", () => {
  it("test_declared_dependencies_when_the_script_imports_a_package_reports_the_undeclared_one", () => {
    const scriptSource = readFileSync(scriptPath, "utf8");
    const declared = alwaysInstalledDependencyNames(readPackageJson());

    const undeclared = thirdPartyImports(scriptSource).filter((name) => !declared.has(name));

    expect(undeclared).toEqual([]);
  });

  it("test_source_font_when_its_provider_is_not_a_declared_dependency_reports_it", () => {
    const scriptSource = readFileSync(scriptPath, "utf8");
    const declared = alwaysInstalledDependencyNames(readPackageJson());

    const sourceFont = scriptSource.match(
      /SOURCE_FONT\s*=\s*join\(ROOT,\s*["']([^"']+)["']/,
    );
    expect(sourceFont, "SOURCE_FONT not found in scripts/build-icon-font.mjs").toBeTruthy();

    const provider = providerPackageOfNodeModulesPath(sourceFont[1]);
    expect(provider, `SOURCE_FONT does not point into node_modules: ${sourceFont[1]}`).toBeTruthy();
    expect(declared.has(provider)).toBe(true);
  });

  it("test_icons_subset_script_when_it_does_not_run_the_icon_font_script_reports_it", () => {
    const packageJson = readPackageJson();

    expect(packageJson.scripts?.["icons:subset"]).toBe("node scripts/build-icon-font.mjs");
  });
});
