import { handleMcp } from "@/sse/handlers/mcp.js";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, x-api-key, Mcp-Session-Id, MCP-Protocol-Version, X-9Router-Search-Combo",
};

export async function OPTIONS() {
  return new Response(null, { headers: CORS_HEADERS });
}

export async function POST(request) {
  return await handleMcp(request);
}

export async function GET() {
  return new Response(JSON.stringify({ error: "Method Not Allowed: use POST for stateless MCP requests" }), {
    status: 405,
    headers: { "Content-Type": "application/json", Allow: "POST, OPTIONS, DELETE", ...CORS_HEADERS },
  });
}

export async function DELETE() {
  return new Response(null, { status: 200, headers: CORS_HEADERS });
}
