import { toOllamaTags } from "open-sse/services/ollamaTags.js";
import { buildModelsList } from "@/app/api/v1/models/route.js";
import { getKeyAccessContext, filterModelsListForKey } from "@/sse/services/keyAccess.js";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "*"
};

export async function OPTIONS() {
  return new Response(null, { headers: CORS_HEADERS });
}

// Ollama-compatible model list. Access follows /v1/models: the dashboard guard
// treats this path like /v1 (open on loopback, API key remote) and the list is
// filtered by what the calling key may use.
export async function GET(request) {
  try {
    const accessContext = await getKeyAccessContext(request);
    // An expired or over-limit key gets the denial, not the catalog.
    if (accessContext?.denied) return accessContext.denied;
    const models = await filterModelsListForKey(accessContext, await buildModelsList(["llm"]));
    return Response.json(toOllamaTags(models), { headers: CORS_HEADERS });
  } catch (error) {
    console.log("Error building Ollama tags:", error);
    return Response.json({ error: error.message }, { status: 500, headers: CORS_HEADERS });
  }
}

