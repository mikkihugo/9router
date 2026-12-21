/**
 * Shared upstream response body limit.
 *
 * Upstream response bodies were read with `response.text()` / `response.json()`
 * and no size bound, so a hostile or broken upstream could return an
 * arbitrarily large body and exhaust memory before the redaction caps ever saw
 * it. `readBodyWithLimit` streams the body, stops and cancels it as soon as it
 * exceeds `maxBytes`, and reports the overflow without exposing body content.
 *
 * Consumer: chatCore nonStreamingHandler / streamingHandler (non-SSE anomaly
 * path) / sseToJsonHandler, and streamToJsonConverter. Genuinely streamed
 * passthrough responses to the client are deliberately NOT bounded here.
 */

// 16 MiB. The largest legitimate completion is a 262144-token output
// (Nous, `maxOutputTokens`) ≈ 1-2 MB of text, and a generated image up to the
// 10 MiB `MAX_IMAGE_BYTES` request cap becomes ~13.3 MiB of base64. 16 MiB
// covers a single largest-case response with headroom while bounding the read.
export const MAX_UPSTREAM_RESPONSE_BYTES = 16 * 1024 * 1024;

// Category-only message: never includes body content.
export const UPSTREAM_BODY_TOO_LARGE_MESSAGE = "Upstream response exceeded the size limit";

export const UPSTREAM_BODY_TOO_LARGE = "upstream_body_too_large";

/** True when the response declares a content-length above `maxBytes`. */
export function contentLengthExceedsLimit(response, maxBytes = MAX_UPSTREAM_RESPONSE_BYTES) {
  const contentLength = Number(response?.headers?.get?.("content-length"));
  return Number.isFinite(contentLength) && contentLength > maxBytes;
}

async function cancelBody(response) {
  try {
    await response?.body?.cancel?.();
  } catch {
    // The body may already be gone; nothing to cancel.
  }
}

/**
 * Read a response body as text, stopping and cancelling once it exceeds
 * `maxBytes`. Returns `{ ok: true, text, bytes }` on success, or
 * `{ ok: false, bytes, reason }` when the limit is exceeded or the read fails.
 * The text is empty on failure, so no body content can leak to a caller.
 */
export async function readBodyWithLimit(response, maxBytes = MAX_UPSTREAM_RESPONSE_BYTES) {
  if (!response) return { ok: false, text: "", bytes: 0, reason: "missing_response" };

  if (contentLengthExceedsLimit(response, maxBytes)) {
    const contentLength = Number(response.headers.get("content-length"));
    await cancelBody(response);
    return { ok: false, text: "", bytes: contentLength, reason: UPSTREAM_BODY_TOO_LARGE };
  }

  if (!response.body || typeof response.body.getReader !== "function") {
    const text = await response.text();
    return text.length > maxBytes
      ? { ok: false, text: "", bytes: text.length, reason: UPSTREAM_BODY_TOO_LARGE }
      : { ok: true, text, bytes: text.length };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, text: "", bytes, reason: UPSTREAM_BODY_TOO_LARGE };
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return { ok: true, text, bytes };
  } catch (error) {
    return { ok: false, text: "", bytes, reason: "read_error", error };
  }
}
