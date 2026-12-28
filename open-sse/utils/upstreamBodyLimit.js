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

// 64 MiB. The largest legitimate completion is a 262144-token output
// (Nous, `maxOutputTokens`) ≈ 1-2 MB of text, but image output is larger:
// `gemini-to-openai.js` base64-encodes Gemini `inlineData` into a chat `data:`
// URI, and `convertResponsesStreamToJson` accumulates Responses
// `image_generation` partial images, so a 4K image can exceed 16 MiB. 64 MiB
// covers that while still bounding the read. Override with
// NINEROUTER_MAX_UPSTREAM_RESPONSE_BYTES (positive integer; anything else warns
// and falls back to the default).
const DEFAULT_MAX_UPSTREAM_RESPONSE_BYTES = 64 * 1024 * 1024;
const MAX_UPSTREAM_RESPONSE_BYTES_LIMIT = 1024 * 1024 * 1024; // 1 GiB
const MAX_UPSTREAM_RESPONSE_BYTES_ENV = "NINEROUTER_MAX_UPSTREAM_RESPONSE_BYTES";

export const MAX_UPSTREAM_RESPONSE_BYTES = (() => {
  const raw = process.env[MAX_UPSTREAM_RESPONSE_BYTES_ENV];
  if (raw === undefined || raw.trim() === "") return DEFAULT_MAX_UPSTREAM_RESPONSE_BYTES;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > MAX_UPSTREAM_RESPONSE_BYTES_LIMIT) {
    console.warn(`[upstreamBodyLimit] ignoring invalid ${MAX_UPSTREAM_RESPONSE_BYTES_ENV}=${raw}; using ${DEFAULT_MAX_UPSTREAM_RESPONSE_BYTES} bytes`);
    return DEFAULT_MAX_UPSTREAM_RESPONSE_BYTES;
  }
  return parsed;
})();

// Category-only messages: never include body content.
export const UPSTREAM_BODY_TOO_LARGE_MESSAGE = "Upstream response exceeded the size limit";
export const UPSTREAM_BODY_READ_FAILED_MESSAGE = "Upstream response body could not be read";

export const UPSTREAM_BODY_TOO_LARGE = "upstream_body_too_large";
export const UPSTREAM_BODY_READ_FAILED = "read_error";

// Structured marker for the body-too-large result. The fallback classification
// must not come from upstream-controlled error text, so the request-scoped
// decision is carried by this code on a response header our own code sets.
export const REQUEST_ERROR_CODE_HEADER = "x-9r-request-error-code";
export const UPSTREAM_BODY_TOO_LARGE_CODE = UPSTREAM_BODY_TOO_LARGE;

export function upstreamBodyTooLargeHeaders() {
  return { [REQUEST_ERROR_CODE_HEADER]: UPSTREAM_BODY_TOO_LARGE_CODE };
}

/** Structured request error code attached by our own error results, or null. */
export function getRequestErrorCode(response) {
  return response?.headers?.get?.(REQUEST_ERROR_CODE_HEADER) ?? null;
}

/** Category-only message for a failed read, keyed by `readBodyWithLimit`'s reason. */
export function upstreamBodyLimitMessage(reason) {
  return reason === UPSTREAM_BODY_READ_FAILED ? UPSTREAM_BODY_READ_FAILED_MESSAGE : UPSTREAM_BODY_TOO_LARGE_MESSAGE;
}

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
    // Count bytes, not UTF-16 code units: multi-byte text is larger on the wire.
    const bytes = Buffer.byteLength(text);
    return bytes > maxBytes
      ? { ok: false, text: "", bytes, reason: UPSTREAM_BODY_TOO_LARGE }
      : { ok: true, text, bytes };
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
    return { ok: false, text: "", bytes, reason: UPSTREAM_BODY_READ_FAILED, error };
  }
}
