import { CLIENT_PING_TIMEOUT_MS } from "./endpointConstants";

// Browser-side health probe: must reach origin (not just CF/TS edge).
// cors mode → res.ok=false for 5xx (e.g. Cloudflare 530 when origin dead).
// /api/health route sets Access-Control-Allow-Origin: * → CORS works through tunnel.
export async function clientPingUrl(url) {
  if (!url) return false;
  try {
    const res = await fetch(`${url}/api/health`, {
      mode: "cors",
      cache: "no-store",
      signal: AbortSignal.timeout(CLIENT_PING_TIMEOUT_MS),
    });
    return res.ok;
  } catch { return false; }
}

// Return the URL that passes the health check first.
export async function clientPingAny(...urls) {
  return Promise.any(urls.filter(Boolean).map(async (url) => {
    if (await clientPingUrl(url)) return url;
    throw new Error("Tunnel URL is unreachable");
  })).catch(() => "");
}
