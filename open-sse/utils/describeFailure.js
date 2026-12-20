/**
 * Category-only description of a listing or quota-probe failure.
 *
 * Error messages can quote response bodies, upstream addresses, or proxy URLs
 * with userinfo credentials, so callers log and return only the category.
 * Consumer: keyedOpenAiModels.js, museModels.js, xaiModels.js, minimaxQuotaRecovery.js.
 */
export function describeFailure(error) {
  if (error instanceof SyntaxError) return "invalid JSON in response";
  if (error?.name === "AbortError" || error?.name === "TimeoutError") return "timed out";
  return "request failed";
}

// Matches scheme://userinfo@ up to the last @ before whitespace, so passwords
// holding a raw @ or / (adapters print them unencoded) are fully covered. A
// URL with an @ later in its path loses that text too: over-redaction is the
// safe direction for a credential filter.
const URL_USERINFO_PATTERN = /(\b[a-z][a-z0-9+.-]*:\/\/)\S*@/gi;
// Schemeless `user:pass@host` as some adapters print it ("proxy alice:pw@host:3128").
// Greedy up to the last @ in the token, so a password holding @ or / is
// covered; `(?!//)` leaves already-redacted scheme://***@ alone. "host:port"
// without @ and plain e-mail addresses (no colon) do not match.
const BARE_USERINFO_PATTERN = /(^|[\s"'(<=,])[^\s"'(<=,:/@]+:(?!\/\/)\S*@/g;

/**
 * Strip `user:pass@` userinfo from URLs inside an error message while keeping
 * the diagnostic text (e.g. "response lost", ECONNREFUSED host:port) intact.
 * Consumer: proxyFetch.js proxy warnings and strictProxy error wrapping.
 */
export function redactUrlCredentials(message) {
  return String(message ?? "")
    .replace(URL_USERINFO_PATTERN, "$1***@")
    .replace(BARE_USERINFO_PATTERN, "$1***@");
}

/**
 * A fresh Error carrying only the message, `name` (callers check
 * AbortError/TimeoutError) and a string `code` (ECONNREFUSED…), each redacted. The original
 * error is dropped, so its `cause`, stack and custom fields, which may quote
 * proxy credentials, never propagate.
 * Consumer: proxyFetch.js non-strict proxy-capable adapter failures.
 */
export function toCredentialFreeError(error) {
  const safe = new Error(redactUrlCredentials(error?.message ?? error));
  if (typeof error?.name === "string") safe.name = redactUrlCredentials(error.name);
  if (typeof error?.code === "string") safe.code = redactUrlCredentials(error.code);
  return safe;
}

const SAFE_ERROR_CATEGORY = /^[a-z0-9_.-]{1,64}$/i;

/**
 * Category-safe message for Responses upstream errors: redacts URL userinfo and
 * never serializes the raw error object (which may carry stack traces or echoed
 * request content). Falls back to a validated code/type category.
 * Consumer: sseToJsonHandler.js, openai-responses.js.
 */
export function describeResponsesFailure(error) {
  if (typeof error?.message === "string" && error.message.trim()) {
    return redactUrlCredentials(error.message);
  }
  const category = [error?.code, error?.type].find((value) => typeof value === "string" && SAFE_ERROR_CATEGORY.test(value));
  return category ? `Responses upstream failed (${category})` : "Upstream Responses stream failed";
}
