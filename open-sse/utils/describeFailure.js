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

// Matches scheme://userinfo@ up to the last @ before the first slash/space, so
// passwords containing raw or percent-encoded @ are fully covered.
const URL_USERINFO_PATTERN = /(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s]*@/gi;
// Schemeless `user:pass@host` as some adapters print it ("proxy alice:pw@host:3128").
// Greedy up to the last @ in the token so a password holding @ is covered;
// "host:port" without @ and plain e-mail addresses (no colon) do not match.
const BARE_USERINFO_PATTERN = /(^|[\s"'(<=,])[^\s"'(<=,:/@]+:[^\s/]*@/g;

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
