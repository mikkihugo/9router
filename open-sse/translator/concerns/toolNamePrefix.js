import { OPENAI_BLOCK, RESPONSES_ITEM } from "../schema/index.js";

// Meta's Responses API caps function tool names at 64 characters. A name that
// would exceed the cap when prefixed is left as-is rather than truncated.
export const MAX_PREFIXED_TOOL_NAME_LEN = 64;

export class ResponsesToolNameCollisionError extends Error {}

function declaredFunctionToolNames(tools) {
  if (!Array.isArray(tools)) return [];
  const names = [];
  for (const tool of tools) {
    if (tool?.type !== OPENAI_BLOCK.FUNCTION) continue;
    if (typeof tool.name === "string" && tool.name) names.push(tool.name);
    else if (typeof tool.function?.name === "string" && tool.function.name) names.push(tool.function.name);
  }
  return names;
}

function buildWireNameMaps(names, prefix) {
  const wireByOriginal = new Map();
  const toolNameMap = new Map();
  for (const name of names) {
    if (wireByOriginal.has(name)) continue;
    const prefixed = `${prefix}${name}`;
    const wire = prefixed.length <= MAX_PREFIXED_TOOL_NAME_LEN ? prefixed : name;
    const existing = toolNameMap.get(wire);
    if (existing !== undefined && existing !== name) {
      throw new ResponsesToolNameCollisionError(
        `Tool name prefix "${prefix}" collision: "${existing}" and "${name}" both map to "${wire}"`
      );
    }
    wireByOriginal.set(name, wire);
    if (wire !== name) toolNameMap.set(wire, name);
  }
  return { wireByOriginal, toolNameMap };
}

function renameDeclaredTool(tool, wireByOriginal) {
  if (tool?.type !== OPENAI_BLOCK.FUNCTION) return tool;
  if (typeof tool.name === "string" && wireByOriginal.has(tool.name)) {
    const wire = wireByOriginal.get(tool.name);
    return wire === tool.name ? tool : { ...tool, name: wire };
  }
  if (typeof tool.function?.name === "string" && wireByOriginal.has(tool.function.name)) {
    const wire = wireByOriginal.get(tool.function.name);
    return wire === tool.function.name ? tool : { ...tool, function: { ...tool.function, name: wire } };
  }
  return tool;
}

function renameInputToolCall(item, wireByOriginal) {
  const isCall = item?.type === RESPONSES_ITEM.FUNCTION_CALL || item?.type === RESPONSES_ITEM.FUNCTION_CALL_OUTPUT;
  if (!isCall || typeof item.name !== "string" || !wireByOriginal.has(item.name)) return item;
  const wire = wireByOriginal.get(item.name);
  return wire === item.name ? item : { ...item, name: wire };
}

function renameToolChoice(toolChoice, wireByOriginal) {
  if (!toolChoice || typeof toolChoice !== "object" || toolChoice.type !== OPENAI_BLOCK.FUNCTION) return toolChoice;
  if (typeof toolChoice.name === "string" && wireByOriginal.has(toolChoice.name)) {
    return { ...toolChoice, name: wireByOriginal.get(toolChoice.name) };
  }
  if (typeof toolChoice.function?.name === "string" && wireByOriginal.has(toolChoice.function.name)) {
    return { ...toolChoice, function: { ...toolChoice.function, name: wireByOriginal.get(toolChoice.function.name) } };
  }
  return toolChoice;
}

/**
 * Prefix declared function tool names on a Responses wire body and return the
 * wire → original map so response translation can restore the caller's names.
 * Only names declared in `tools` are rewritten (never double-prefixed, and
 * undeclared history calls stay consistent with what the caller sent).
 */
export function prefixResponsesToolNames(body, prefix) {
  const names = declaredFunctionToolNames(body?.tools);
  if (names.length === 0) return { body, toolNameMap: null };

  const { wireByOriginal, toolNameMap } = buildWireNameMaps(names, prefix);
  const next = {
    ...body,
    tools: body.tools.map((tool) => renameDeclaredTool(tool, wireByOriginal)),
  };
  if (Array.isArray(body.input)) {
    next.input = body.input.map((item) => renameInputToolCall(item, wireByOriginal));
  }
  if (body.tool_choice !== undefined) {
    next.tool_choice = renameToolChoice(body.tool_choice, wireByOriginal);
  }
  return { body: next, toolNameMap };
}
