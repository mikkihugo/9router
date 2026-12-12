import { applyEdits, createScanner, getNodeValue, modify, parseTree, SyntaxKind } from "jsonc-parser";

const CUSTOM_MODELS = "customModels";
const ROUTER_MODEL_PREFIX = "custom:9Router";
const PARSE_OPTIONS = { allowTrailingComma: true, disallowComments: false };

export class DroidSettingsError extends Error {}

export function is9RouterModelId(id) {
  return typeof id === "string" && id.startsWith(ROUTER_MODEL_PREFIX);
}

function properties(node, name) {
  return (node.children || []).filter((child) => child.children?.[0]?.value === name);
}

function inspectSettings(text) {
  const errors = [];
  const root = parseTree(text, errors, PARSE_OPTIONS);
  if (errors.length || root?.type !== "object") {
    throw new DroidSettingsError("Droid settings must be a valid JSON or JSONC object. The file was not changed.");
  }
  const [property, duplicate] = properties(root, CUSTOM_MODELS);
  const models = property?.children[1];
  if (duplicate || (models && models.type !== "array")) {
    throw new DroidSettingsError("Droid settings must have at most one customModels array. The file was not changed.");
  }
  const entries = models?.children || [];
  const owned = [];
  for (const [index, entry] of entries.entries()) {
    const [id, duplicateId] = properties(entry, "id");
    if (entry.type !== "object" || duplicateId) {
      throw new DroidSettingsError("Droid customModels must contain objects without duplicate IDs within an entry. The file was not changed.");
    }
    if (is9RouterModelId(id?.children[1]?.value)) owned.push(index);
  }
  return { root, property, models, entries, owned };
}

/** Read the same JSONC document shape that Apply and Reset accept. */
export function parseDroidSettings(text) {
  return getNodeValue(inspectSettings(text).root);
}

function removeChildren(text, children, indexes) {
  const scanner = createScanner(text, true);
  const edits = [];
  const omitted = new Set(indexes);
  const lastKept = children.findLastIndex((_, index) => !omitted.has(index));

  function commaAfter(node) {
    scanner.setPosition(node.offset + node.length);
    return scanner.scan() === SyntaxKind.CommaToken
      ? { offset: scanner.getTokenOffset(), length: 1, content: "" }
      : null;
  }

  // Delete only the selected tokens. Removing the whole interval would also
  // delete comments between a 9Router entry and the next unrelated model.
  for (const index of indexes) {
    const { offset, length } = children[index];
    edits.push({ offset, length, content: "" });
    const comma = commaAfter(children[index]);
    if (comma) edits.push(comma);
  }
  if (lastKept >= 0 && lastKept < children.length - 1 && !commaAfter(children.at(-1))) {
    const comma = commaAfter(children[lastKept]);
    if (comma) edits.push(comma);
  }
  return applyEdits(text, edits);
}

/**
 * Replace only the personal 9Router entries, retaining unrelated JSONC text.
 * The selected primary is already first in additions; Reset supplies none.
 */
export function editDroidSettings(text, additions = [], promoteFirst = false) {
  const { root, property, models, entries, owned } = inspectSettings(text);
  if (!additions.length && !property) return text;
  if (!additions.length && owned.length === entries.length) {
    return removeChildren(text, root.children, [root.children.indexOf(property)]);
  }

  const formattingOptions = { insertSpaces: true, tabSize: 2, eol: text.includes("\r\n") ? "\r\n" : "\n" };
  if (!models) {
    return applyEdits(text, modify(text, [CUSTOM_MODELS], additions, { formattingOptions }));
  }

  let updated = owned.length ? removeChildren(text, entries, owned) : text;
  for (const [index, entry] of additions.entries()) {
    const position = index === 0 && promoteFirst ? 0 : -1;
    updated = applyEdits(updated, modify(updated, [CUSTOM_MODELS, position], entry, {
      formattingOptions,
      isArrayInsertion: true,
    }));
  }
  return updated;
}

/** Build the existing personal entry format and move only the requested new primary. */
export function buildDroidModelEntries({ baseUrl, apiKey, model, models, activeModel }) {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) return null;
  const requested = Array.isArray(models) ? models : [model];
  const normalizedBaseUrl = baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1`;
  const entries = requested.flatMap((name, slot) => typeof name === "string" && name.trim() ? [{
    model: name,
    id: `${ROUTER_MODEL_PREFIX}-${slot}`,
    baseUrl: normalizedBaseUrl,
    apiKey: apiKey || "your_api_key",
    displayName: name,
    maxOutputTokens: 131072,
    noImageSupport: false,
    provider: "openai",
  }] : []);
  if (!entries.length) return null;

  const promoteFirst = activeModel !== "";
  const selected = entries.findIndex((entry) => entry.model === activeModel);
  if (promoteFirst && selected > 0) entries.unshift(...entries.splice(selected, 1));
  entries.forEach((entry, index) => { entry.index = index; });
  return { entries, promoteFirst };
}
