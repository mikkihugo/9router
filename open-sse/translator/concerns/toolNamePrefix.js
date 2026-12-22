import { OPENAI_BLOCK, RESPONSES_ITEM } from "../schema/index.js";

// Meta's Responses API caps function tool names at 64 characters. A name that
// would exceed the cap when prefixed is left as-is rather than truncated.
export const MAX_PREFIXED_TOOL_NAME_LEN = 64;

// Meta rejects a Muse Code subscription Responses request with 403
// client_attestation_denied when a flat function tool declares a name that
// collides with one of Muse Code's builtins. The gate reads the declared tool
// names, not the client identity: headers, user agent and the rest of the
// payload do not change the outcome, and ONE colliding name fails the whole
// request.
//
// This is the v3 collision set from the wire adapter contract shipped with
// opencode-muse-auth@0.5.0 (ADAPTER_CONTRACT.md, "Builtin collision set (v3)"):
// 40 names from the 1.4.14 binary's tool catalog plus `muse exec` captures, each
// probed individually against api.meta.ai on 2026-10-30. `tool_search` stays in
// the set defensively. The earlier union of cheaper-inference/OmniRoute #18720
// and BlockedPath/pi-meta-oauth #37/#39/#41 is a subset of it, so every name
// that was aliased before is still aliased.
export const MUSE_CODE_RESERVED_TOOL_NAMES = new Set([
  "workflow",
  "read_file",
  "write_file",
  "edit_file",
  "bash",
  "bash_input",
  "search",
  "web_search",
  "web_fetch",
  "powershell",
  "powershell_input",
  "read_memory",
  "add_memory",
  "edit_memory",
  "read_skill",
  "write_todos",
  "monitor",
  "work_status",
  "work_list",
  "work_stop",
  "snooze_reminder",
  "apply_patch",
  "shell",
  "create_goal",
  "get_goal",
  "update_goal",
  "report_progress",
  "request_user_input",
  "cron_create",
  "cron_delete",
  "cron_list",
  "send_session_message",
  "list_peer_sessions",
  "subagent_send_message",
  "subagent_cancel",
  "subagent_spawn",
  "subagent_status",
  "subagent_wait",
  "subagent_read_result",
  "tool_search",
]);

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

// Deterministic, collision-safe alias: try `<prefix><name>`, then
// `<prefix><name>_2`, `_3`, … until the wire name is unused. `reserved` holds
// every declared tool name plus aliases already assigned, so a request that
// already carries `_bash` (or a whole chain of them) pushes the new alias to
// the next free slot. The same request always yields the same alias, and the
// wire → original map returned below makes it reversible on every reply path.
function deterministicWireName(name, prefix, reserved) {
  const base = `${prefix}${name}`;
  if (base.length > MAX_PREFIXED_TOOL_NAME_LEN) return null;
  let candidate = base;
  let suffix = 2;
  while (reserved.has(candidate)) {
    candidate = `${base}_${suffix}`;
    if (candidate.length > MAX_PREFIXED_TOOL_NAME_LEN) return null;
    suffix += 1;
  }
  return candidate;
}

function buildWireNameMaps(names, prefix, aliasAll = false) {
  const uniqueNames = [...new Set(names)];
  const reserved = new Set(uniqueNames);
  const wireByOriginal = new Map();
  const toolNameMap = new Map();
  for (const name of uniqueNames) {
    if (!aliasAll && !MUSE_CODE_RESERVED_TOOL_NAMES.has(name)) continue;
    const wire = deterministicWireName(name, prefix, reserved);
    if (wire === null || wire === name) continue;
    reserved.add(wire);
    wireByOriginal.set(name, wire);
    toolNameMap.set(wire, name);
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
 * Alias declared function tool names on a Responses wire body and return the
 * wire → original map so response translation can restore the caller's names.
 * Only names in MUSE_CODE_RESERVED_TOOL_NAMES are rewritten; every other tool
 * name passes through unchanged. Only names declared in `tools` are aliased
 * (never double-prefixed, and undeclared history calls stay consistent with
 * what the caller sent).
 *
 * `aliasAll` rewrites every declared function tool instead of the collision set
 * alone. It is the fallback the executor uses after Meta refuses a request the
 * collision set did not cover: a Muse builtin this release does not know yet
 * cannot take the subscription lane down. See ADAPTER_CONTRACT v3, "Automatic
 * fallback".
 */
export function prefixResponsesToolNames(body, prefix, { aliasAll = false } = {}) {
  const names = declaredFunctionToolNames(body?.tools);
  if (names.length === 0) return { body, toolNameMap: null };

  const { wireByOriginal, toolNameMap } = buildWireNameMaps(names, prefix, aliasAll);
  if (wireByOriginal.size === 0) return { body, toolNameMap: null };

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
