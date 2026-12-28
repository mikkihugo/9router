import { FORMATS } from "../translator/formats.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";

// Opt-in per-connection mode on the `muse` provider: drive the locally installed,
// signed-in `muse` CLI through Meta's official `@muse-code/sdk` (`muse serve` over MSP).
// The connection stores NO credential; auth never leaves the Muse Code CLI.
export const MUSE_CLI_AUTH_MODE = "muse-cli";
export const MUSE_CLI_BASE_URL = "muse-cli://sdk";

// Kept out of PROVIDERS so the HTTP transport baseline stays byte-identical.
export const MUSE_CLI_TRANSPORT = Object.freeze({
  format: FORMATS.OPENAI,
  baseUrl: MUSE_CLI_BASE_URL,
});

const TOOL_ITEM_TYPES = new Set([
  "function_call",
  "function_call_output",
  "custom_tool_call",
  "custom_tool_call_output",
]);

export function isMuseCliConnection(connection) {
  return connection?.providerSpecificData?.authMode === MUSE_CLI_AUTH_MODE;
}

// Connection-level eligibility for a tool-bearing request. The muse-cli
// transport is text-only, so connection selection must skip it instead of
// spending an attempt on a refusal that ends the combo member's turn.
export function connectionSupportsClientTools(connection) {
  return !isMuseCliConnection(connection);
}

// Lazy by contract: importing this module (or any executor/registry) must never
// load `@muse-code/sdk` for other providers or HTTP `muse` connections.
export async function loadMuseSdk() {
  return import("@muse-code/sdk");
}

// A request that needs the client-tool contract: a tool declaration, a tool
// choice, or tool-call/result history. MSP has none — `turn/start` carries no
// `tools` member and a turn input part is text|image|skill|video — so such a
// request can never be served by this transport.
export function requestUsesClientTools(body) {
  if (!body || typeof body !== "object") return false;
  if (Array.isArray(body.tools) && body.tools.length > 0) return true;
  if (body.tool_choice !== undefined && body.tool_choice !== null && body.tool_choice !== "none") return true;

  const items = Array.isArray(body.messages)
    ? body.messages
    : Array.isArray(body.input)
      ? body.input
      : [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    if (item.role === "tool") return true;
    if (Array.isArray(item.tool_calls) && item.tool_calls.length > 0) return true;
    if (TOOL_ITEM_TYPES.has(item.type)) return true;
    if (Array.isArray(item.content) && item.content.some((b) => b?.type === "tool_use" || b?.type === "tool_result")) {
      return true;
    }
  }
  return false;
}

// Map MSP `ModelCatalogEntry` rows to the model rows 9router's pickers read.
export function normalizeMuseCatalogModels(rows) {
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((row) => typeof row?.modelId === "string" && row.modelId.trim().length > 0)
    .map((row) => {
      // /v1/models reads live limits from `capabilities`; the SDK's own
      // contextLimit/outputLimit win when present, otherwise the static Muse
      // fallback (1007997/128000) fills in.
      const capabilities = { ...getCapabilitiesForModel("muse", row.modelId) };
      if (Number.isFinite(row.contextLimit)) capabilities.contextWindow = row.contextLimit;
      if (Number.isFinite(row.outputLimit)) capabilities.maxOutput = row.outputLimit;
      return {
        id: row.modelId,
        name: row.displayLabel || row.modelId,
        capabilities,
        ...(Number.isFinite(row.contextLimit) ? { contextLength: row.contextLimit } : {}),
        ...(Number.isFinite(row.outputLimit) ? { maxOutputTokens: row.outputLimit } : {}),
        ...(Array.isArray(row.variants) && row.variants.length > 0 ? { thinking_levels: row.variants } : {}),
      };
    });
}
