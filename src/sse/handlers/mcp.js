import { extractApiKey, isValidApiKey } from "../services/auth.js";
import { getSettings, getCombos } from "@/lib/localDb";
import { AI_PROVIDERS, resolveProviderId } from "@/shared/constants/providers.js";
import { handleSearch } from "./search.js";
import * as log from "../utils/logger.js";

const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
// Versions this server actually implements. `initialize` must answer with one of
// these, never echo an unsupported version the client asked for.
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "9router-search", version: "1.0.0" };
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, x-api-key, Mcp-Session-Id, MCP-Protocol-Version, X-9Router-Search-Combo",
};

const WEB_SEARCH_TOOL = {
  name: "web_search",
  description:
    "Search the web using 9Router's configured search combo or search provider. Returns titles, URLs, snippets, and optional page content.",
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "The web search query.",
      },
      max_results: {
        type: "integer",
        minimum: 1,
        maximum: 20,
        description: "Maximum number of results to return (default: 5).",
      },
      search_type: {
        type: "string",
        enum: ["web", "news", "images", "videos"],
        description: "Type of search to perform (default: web).",
      },
      time_range: {
        type: "string",
        enum: ["day", "week", "month", "year"],
        description: "Optional recency filter.",
      },
      domain_filter: {
        type: "array",
        items: { type: "string" },
        description: "Optional list of domains to include (or exclude with leading '-').",
      },
      combo: {
        type: "string",
        description: "Optional 9Router search combo name or search provider ID to override the default.",
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
};

function jsonRpcResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS,
    },
  });
}

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: "2.0", id: id ?? null, error: err };
}

function isSearchCapableProvider(providerRef) {
  if (!providerRef || typeof providerRef !== "string") return false;
  const base = providerRef.includes("/") ? providerRef.split("/")[0] : providerRef;
  const resolved = AI_PROVIDERS[resolveProviderId(base)];
  return Boolean(resolved?.searchConfig || resolved?.searchViaChat);
}

function extractComboModelString(entry) {
  if (typeof entry === "string") return entry;
  if (entry && typeof entry === "object") {
    return entry.model || entry.provider || entry.id || "";
  }
  return "";
}

/**
 * Pick the search combo/provider to use when calling handleSearch.
 * Precedence:
 *   1. Tool argument `combo` or `provider`
 *   2. URL query `?combo=` or `?provider=`
 *   3. Header `X-9Router-Search-Combo`
 *   4. Setting `defaultSearchCombo`
 *   5. Auto-detected search combo from `getCombos()` (preferring name "search" / "web-search")
 */
export async function resolveSearchTarget(args, request, settings) {
  const argTarget = (args?.combo || args?.provider || "").trim();
  if (argTarget) return argTarget;

  const url = new URL(request.url);
  const queryTarget = (url.searchParams.get("combo") || url.searchParams.get("provider") || "").trim();
  if (queryTarget) return queryTarget;

  const headerTarget = (request.headers.get("x-9router-search-combo") || "").trim();
  if (headerTarget) return headerTarget;

  const settingTarget = (settings?.defaultSearchCombo || "").trim();
  if (settingTarget) return settingTarget;

  const combos = await getCombos();
  if (Array.isArray(combos) && combos.length > 0) {
    const searchCombos = combos.filter((c) => {
      if (!c?.name || !Array.isArray(c.models) || c.models.length === 0) return false;
      return c.models.every((m) => isSearchCapableProvider(extractComboModelString(m)));
    });
    if (searchCombos.length > 0) {
      const preferred = searchCombos.find((c) => /^(?:web[-_]?)?search$/i.test(c.name));
      return (preferred || searchCombos[0]).name;
    }
  }

  return null;
}

function formatSearchResultsMarkdown(query, data) {
  const results = Array.isArray(data?.results) ? data.results : [];
  if (results.length === 0) {
    return `No results found for "${query}".`;
  }

  const lines = [`Search results for "${query}" (${results.length}):`];
  for (let i = 0; i < results.length; i++) {
    const r = results[i] || {};
    const title = r.title || r.url || `Result ${i + 1}`;
    const url = r.url || "";
    const meta = [r.published_at, r.citation?.provider].filter(Boolean).join(" · ");
    lines.push("");
    lines.push(`${i + 1}. **${title}**${meta ? ` (${meta})` : ""}`);
    if (url) lines.push(`   ${url}`);
    if (r.snippet) lines.push(`   ${String(r.snippet).trim()}`);
    if (r.content && r.content !== r.snippet) {
      const excerpt = String(r.content).trim().slice(0, 600);
      lines.push(`   ${excerpt}`);
    }
  }
  return lines.join("\n");
}

function buildSearchRequest(originalRequest, payload) {
  const url = new URL("/v1/search", originalRequest.url);
  const headers = new Headers({ "Content-Type": "application/json" });
  for (const name of ["authorization", "x-api-key", "x-goog-api-key"]) {
    const val = originalRequest.headers.get(name);
    if (val) headers.set(name, val);
  }
  return new Request(url.toString(), {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
}

async function handleToolCall(id, params, request, settings, searchFn) {
  const toolName = params?.name;
  const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};

  if (toolName !== "web_search") {
    return rpcError(id, -32602, `Unknown tool: ${toolName || "(missing)"}`);
  }

  const query = typeof args.query === "string" ? args.query.trim() : "";
  if (!query) {
    return rpcResult(id, {
      content: [{ type: "text", text: "Missing required argument: query" }],
      isError: true,
    });
  }

  const target = await resolveSearchTarget(args, request, settings);
  if (!target) {
    return rpcResult(id, {
      content: [
        {
          type: "text",
          text: "No search combo configured. Pass ?combo=<name> on the /v1/mcp URL, pass combo in tool arguments, or create a search combo in 9Router.",
        },
      ],
      isError: true,
    });
  }

  const searchPayload = {
    model: target,
    query,
  };
  if (typeof args.max_results === "number") searchPayload.max_results = args.max_results;
  if (typeof args.search_type === "string") searchPayload.search_type = args.search_type;
  if (typeof args.time_range === "string") searchPayload.time_range = args.time_range;
  if (Array.isArray(args.domain_filter)) searchPayload.domain_filter = args.domain_filter;

  const searchRes = await searchFn(buildSearchRequest(request, searchPayload));
  let data = null;
  try {
    data = await searchRes.json();
  } catch {
    data = null;
  }

  if (!searchRes.ok) {
    const errMsg = data?.error?.message || data?.error || `Search failed with HTTP ${searchRes.status}`;
    return rpcResult(id, {
      content: [{ type: "text", text: String(errMsg) }],
      isError: true,
    });
  }

  const text = formatSearchResultsMarkdown(query, data);
  return rpcResult(id, {
    content: [{ type: "text", text }],
    structuredContent: data || { results: [] },
    isError: false,
  });
}

async function processRpcMessage(msg, request, settings, searchFn) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return rpcError(msg?.id ?? null, -32600, "Invalid JSON-RPC 2.0 request");
  }

  // Notifications have no id and expect no JSON-RPC response body.
  const isNotification = msg.id === undefined;
  const { id, method, params } = msg;

  switch (method) {
    case "initialize": {
      const requested =
        typeof params?.protocolVersion === "string" ? params.protocolVersion.trim() : "";
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : DEFAULT_PROTOCOL_VERSION;
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    }
    case "notifications/initialized":
    case "notifications/cancelled":
      return null;
    case "ping":
      return isNotification ? null : rpcResult(id, {});
    case "tools/list":
      return isNotification ? null : rpcResult(id, { tools: [WEB_SEARCH_TOOL] });
    case "tools/call":
      return isNotification ? null : await handleToolCall(id, params, request, settings, searchFn);
    default:
      return isNotification ? null : rpcError(id, -32601, `Method not found: ${method}`);
  }
}

/**
 * Handle Streamable HTTP MCP requests at /v1/mcp.
 * Exposes 9Router's configured search combo as an MCP `web_search` tool.
 *
 * @param {Request} request
 * @param {{ searchFn?: typeof handleSearch }} [deps]
 */
export async function handleMcp(request, deps = {}) {
  const searchFn = deps.searchFn || handleSearch;
  const settings = await getSettings();

  if (settings?.requireApiKey) {
    const apiKey = extractApiKey(request);
    if (!apiKey) {
      log.warn("MCP", "Missing API key (requireApiKey=true)");
      return jsonRpcResponse(rpcError(null, -32001, "Missing API key"), 401);
    }
    const valid = await isValidApiKey(apiKey);
    if (!valid) {
      log.warn("MCP", "Invalid API key (requireApiKey=true)");
      return jsonRpcResponse(rpcError(null, -32001, "Invalid API key"), 401);
    }
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonRpcResponse(rpcError(null, -32700, "Parse error: invalid JSON"), 400);
  }

  if (Array.isArray(body)) {
    if (body.length === 0) {
      return jsonRpcResponse(rpcError(null, -32600, "Invalid Request: empty batch"), 400);
    }
    const responses = [];
    for (const item of body) {
      const res = await processRpcMessage(item, request, settings, searchFn);
      if (res !== null) responses.push(res);
    }
    if (responses.length === 0) {
      return new Response(null, { status: 202, headers: CORS_HEADERS });
    }
    return jsonRpcResponse(responses, 200);
  }

  const res = await processRpcMessage(body, request, settings, searchFn);
  if (res === null) {
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }
  return jsonRpcResponse(res, 200);
}
