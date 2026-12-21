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

// Tokenise once on whitespace and scan each token with indexOf/lastIndexOf only:
// regexes like scheme://\S*@ backtrack quadratically on repeated "http://" text
// that has no "@".
const WHITESPACE_SPLIT_PATTERN = /(\s+)/;
const SCHEME_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\//i;
const BARE_USERNAME_PATTERN = /([^\s"'(<=,:/@]+)$/;

/**
 * Decide whether the first @ after scheme:// sits in the authority userinfo
 * rather than in the path, query or fragment. Passwords may hold raw / and @,
 * so a / before the @ is accepted only when the segment before it has a colon
 * (user:pass/...), and an @ inside the password is included only when no /, ?
 * or # separates it from the next @.
 */
function findUrlUserinfoEnd(token, authorityStart) {
  const firstAt = token.indexOf("@", authorityStart);
  if (firstAt === -1) return -1;
  const prefix = token.slice(authorityStart, firstAt);
  if (prefix.includes("?") || prefix.includes("#")) return -1;
  const firstSlash = prefix.indexOf("/");
  if (firstSlash !== -1 && !prefix.slice(0, firstSlash).includes(":")) return -1;

  let atIndex = firstAt;
  const hostStart = firstAt + 1;
  const hostRest = token.slice(hostStart);
  const hostEnd = hostRest.search(/[/?#]/);
  const authorityTail = hostEnd === -1 ? hostRest : hostRest.slice(0, hostEnd);
  const laterAt = authorityTail.lastIndexOf("@");
  if (laterAt !== -1) atIndex = hostStart + laterAt;
  return atIndex;
}

function redactToken(token) {
  if (!token.includes("@")) return token;

  let redacted = token;
  const schemeMatch = SCHEME_PATTERN.exec(redacted);
  if (schemeMatch) {
    const authorityStart = schemeMatch.index + schemeMatch[0].length;
    const atIndex = findUrlUserinfoEnd(redacted, authorityStart);
    if (atIndex > authorityStart) {
      redacted = `${redacted.slice(0, authorityStart)}***@${redacted.slice(atIndex + 1)}`;
    }
  }

  // Schemeless `user:pass@host` as adapters print it ("proxy alice:pw@host:3128").
  // Without a scheme, `note:foo@bar.com` is syntactically identical to a
  // port-less credential (`alice:pw@resolver.internal`), so we fail closed and
  // redact both rather than risk leaking bare passwords.
  const colonIndex = redacted.indexOf(":");
  if (colonIndex > 0 && redacted.slice(colonIndex + 1, colonIndex + 3) !== "//") {
    const usernameMatch = BARE_USERNAME_PATTERN.exec(redacted.slice(0, colonIndex));
    const atIndex = redacted.lastIndexOf("@");
    if (usernameMatch && atIndex > colonIndex) {
      const prefix = redacted.slice(0, colonIndex - usernameMatch[1].length);
      const host = redacted.slice(atIndex + 1);
      return `${prefix}***@${host}`;
    }
  }

  return redacted;
}

/**
 * Strip `user:pass@` userinfo from URLs inside an error message while keeping
 * the diagnostic text (e.g. "response lost", ECONNREFUSED host:port) intact.
 * Consumer: proxyFetch.js proxy warnings and strictProxy error wrapping.
 */
export function redactUrlCredentials(message) {
  return String(message ?? "")
    .split(WHITESPACE_SPLIT_PATTERN)
    .map(redactToken)
    .join("");
}

/**
 * A fresh Error carrying only the message, `name` (callers check
 * AbortError/TimeoutError) and a string `code` (ECONNREFUSED…), each redacted.
 * Custom fields and the original stack are dropped; `cause` is recursively
 * redacted so callers reading `error.cause?.code` keep the low-level category.
 * Consumer: proxyFetch.js non-strict proxy-capable adapter failures.
 */
export function toCredentialFreeError(error) {
  const safe = new Error(redactUrlCredentials(error?.message ?? error));
  if (typeof error?.name === "string") safe.name = redactUrlCredentials(error.name);
  if (typeof error?.code === "string") safe.code = redactUrlCredentials(error.code);
  if (error?.cause !== undefined) safe.cause = toCredentialFreeError(error.cause);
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
