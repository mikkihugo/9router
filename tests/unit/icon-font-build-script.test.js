import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const scriptPath = path.join(repoRoot, "scripts", "build-icon-font.mjs");
const packageJsonPath = path.join(repoRoot, "package.json");
const lockfilePath = process.env.ICON_FONT_TEST_LOCKFILE ?? path.join(repoRoot, "bun.lock");

const NODE_BUILTINS = new Set(builtinModules);
const STRING_OR_COMMENT_PATTERN =
  /("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
const STRING_OR_TRAILING_COMMA_PATTERN = /("(?:[^"\\]|\\.)*")|,(\s*[}\]])/g;

function readPackageJson() {
  return JSON.parse(readFileSync(packageJsonPath, "utf8"));
}

// bun.lock is JSON with trailing commas. Drop only commas outside strings.
function readLockfile() {
  const text = readFileSync(lockfilePath, "utf8");
  return JSON.parse(text.replace(STRING_OR_TRAILING_COMMA_PATTERN, (_m, str, tail) => str ?? tail));
}

// Blank out comments but keep string literals, so a commented-out import is
// not counted and a "//" inside a string does not truncate the line.
function stripComments(source) {
  return source.replace(STRING_OR_COMMENT_PATTERN, (_match, stringLiteral) => stringLiteral ?? "");
}

// Collects the specifier of `import ... from "x"`, a bare `import "x"`,
// `export ... from "x"` and a dynamic `import("x")`. Static forms are anchored
// to the start of a statement so a "from" inside a string is not an import.
function collectBareImportSpecifiers(source) {
  const code = stripComments(source);
  const specifiers = new Set();
  const patterns = [
    /^\s*import\s+[^;"'`]*?\bfrom\s+["']([^"']+)["']/gm,
    /^\s*import\s+["']([^"']+)["']/gm,
    /^\s*export\s+[^;"'`]*?\bfrom\s+["']([^"']+)["']/gm,
    /(?<![\w$."'`])import\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of code.matchAll(pattern)) specifiers.add(match[1]);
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

// Every dependency and devDependency in package.json, with its range, that
// the lockfile's root workspace does not list with the same range.
function dependenciesMissingFromLockfile(packageJson, lockfile) {
  const rootWorkspace = lockfile.workspaces?.[""] ?? {};
  const missing = [];
  for (const section of ["dependencies", "devDependencies"]) {
    for (const [name, range] of Object.entries(packageJson[section] ?? {})) {
      if (rootWorkspace[section]?.[name] !== range) missing.push(`${section}: ${name}@${range}`);
    }
  }
  return missing;
}

describe("icon font build script dependencies", () => {
  it("test_declared_dependencies_when_the_script_imports_a_package_reports_the_undeclared_one", () => {
    const scriptSource = readFileSync(scriptPath, "utf8");
    const declared = alwaysInstalledDependencyNames(readPackageJson());

    const undeclared = thirdPartyImports(scriptSource).filter((name) => !declared.has(name));

    expect(undeclared).toEqual([]);
  });

  // Guards an adjacent invariant (already true at base), not this change.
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

  // Guards an adjacent invariant (already true at base), not this change.
  it("test_icons_subset_script_when_it_does_not_run_the_icon_font_script_reports_it", () => {
    const packageJson = readPackageJson();

    expect(packageJson.scripts?.["icons:subset"]).toBe("node scripts/build-icon-font.mjs");
  });

  it("test_lockfile_when_a_declared_dependency_is_missing_reports_it", () => {
    expect(dependenciesMissingFromLockfile(readPackageJson(), readLockfile())).toEqual([]);
  });

  it("test_import_scan_when_given_dynamic_and_reexport_forms_finds_them_but_not_comments", () => {
    const source = [
      '// import "commented-line"',
      '/* import x from "commented-block" */',
      'import a from "static-pkg";',
      'export { b } from "reexport-pkg";',
      'const c = await import("dynamic-pkg");',
    ].join("\n");

    expect(collectBareImportSpecifiers(source).sort()).toEqual([
      "dynamic-pkg",
      "reexport-pkg",
      "static-pkg",
    ]);
  });
});
