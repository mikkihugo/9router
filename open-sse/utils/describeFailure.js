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

// Tokenise once on whitespace, then scan each token a constant number of times.
// Regexes such as `scheme://\S*@` or `\b[a-z][a-z0-9+.-]*://` restart at every
// word boundary and rescan the token, and a per-scheme forward scan to a
// distant '@' is quadratic when many `scheme://` precede one far '@'. Instead,
// one backward pass precomputes the next '@', the next authority terminator
// ('?', '#', whitespace) and the next '/', and one forward pass precomputes the
// previous '@'; every per-scheme decision is then O(1) lookups plus the bounded
// first-segment check (up to the first '/').
const WHITESPACE_SPLIT_PATTERN = /(\s+)/;
const SCHEME_SEPARATOR = "://";
const MAX_CAUSE_DEPTH = 5;
// A token longer than this is replaced wholesale rather than scanned: the four
// per-token Int32Arrays cost 16 B/char, so a 50 MB token would add ~800 MB RSS.
// Replacing the token (rather than truncating to the cap) keeps no characters
// from it, so a credential straddling the cap cannot survive as a prefix;
// truncation would risk leaking `user:pass` when the '@' falls beyond the cut.
const MAX_REDACTION_TOKEN_LENGTH = 1024 * 1024;
// A whole message longer than this is replaced wholesale rather than split:
// `x:y@z ` repeated to 100 MB makes the whitespace-split array alone ~2.5 GB.
// 1 MiB matches the per-token cap: dense tiny tokens at 4 MiB cost 1.35 s /
// 538 MB, at 1 MiB about 0.3 s / 135 MB. The message cap is checked first with a
// strict `>`, so a message of exactly 1 MiB that is a single at-cap token is
// still processed (the token cap is a backstop; a token cannot exceed its
// message). Replace rather than truncate for the same straddling reason as the
// token cap.
const MAX_REDACTION_MESSAGE_LENGTH = 1024 * 1024;

const FORBIDDEN_USERNAME_TABLE = new Uint8Array(128);
for (const code of [9, 10, 11, 12, 13, 32, 34, 39, 40, 60, 61, 62, 44, 58, 47, 64]) {
  FORBIDDEN_USERNAME_TABLE[code] = 1;
}

const SEGMENT_BOUNDARY_TABLE = new Uint8Array(128);
for (const code of [9, 10, 11, 12, 13, 32, 44, 59, 41, 93, 125, 34, 39, 60, 62, 61, 40, 91, 123]) {
  SEGMENT_BOUNDARY_TABLE[code] = 1;
}

function isSchemeCharCode(code) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 43 || code === 45 || code === 46;
}

function isWordCharCode(code) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isAlphaCharCode(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isUsernameCharCode(code) {
  return code >= 128 || FORBIDDEN_USERNAME_TABLE[code] === 0;
}

function isSegmentBoundary(code) {
  return code < 128 && SEGMENT_BOUNDARY_TABLE[code] === 1;
}

function isDigitCharCode(code) {
  return code >= 48 && code <= 57;
}

function isWhitespaceCode(code) {
  return code === 32 || code === 9 || code === 10 || code === 11 || code === 12 || code === 13;
}

/**
 * Find the next `scheme://` at or after `from`, linearly. Returns the scheme
 * start index and the index just past `://`, or null. The scheme start is the
 * leftmost letter of the scheme-character run that ends at the separator and
 * sits on a word boundary, matching `\b[a-z][a-z0-9+.-]*`.
 */
function findScheme(token, from) {
  let searchFrom = from;
  while (searchFrom + SCHEME_SEPARATOR.length <= token.length) {
    const separator = token.indexOf(SCHEME_SEPARATOR, searchFrom);
    if (separator === -1) return null;
    let runStart = separator;
    while (runStart > 0 && isSchemeCharCode(token.charCodeAt(runStart - 1))) runStart--;
    for (let index = runStart; index < separator; index++) {
      if (!isAlphaCharCode(token.charCodeAt(index))) continue;
      const before = index === 0 ? -1 : token.charCodeAt(index - 1);
      if (before === -1 || !isWordCharCode(before)) {
        return { index, authorityStart: separator + SCHEME_SEPARATOR.length };
      }
    }
    searchFrom = separator + SCHEME_SEPARATOR.length;
  }
  return null;
}

/** True when `segment` ends in `:<digits>` (a host port, not userinfo). */
function endsWithPort(segment) {
  let index = segment.length - 1;
  while (index >= 0 && isDigitCharCode(segment.charCodeAt(index))) index--;
  return index >= 0 && segment.charCodeAt(index) === 58 && index < segment.length - 1;
}

/**
 * Decide whether an @ after the scheme's authority start sits in the authority
 * userinfo rather than in the path, query or fragment. Uses the precomputed
 * delimiter arrays, so no character is rescanned per scheme. Only the first '/'
 * before the '@' decides: a segment with a non-port colon is a password slash
 * (`u:a/b/c@h`), while a port or colon-less segment ends the authority. An '@'
 * inside the password is included only while no '/', '?' or '#' separates it
 * from the next '@'.
 *
 * Known ambiguities, accepted: an all-digit password before a raw '/'
 * (`http://u:12345/@h`) is indistinguishable from `host:port/` and is left
 * visible; a raw `?` or `#` inside a password (`http://u:p?x@h`) is treated as
 * the query/fragment and left visible (RFC 3986 requires percent-encoding, and
 * the encoded form is redacted). The alternative would redact `host:port/`
 * paths that carry no credentials.
 */
function findUrlUserinfoEnd(token, authorityStart, nextAt, nextTerminator, nextSlash, previousAt) {
  const at = nextAt[authorityStart];
  if (at === -1) return -1;
  const terminator = nextTerminator[authorityStart];
  if (terminator !== -1 && terminator < at) return -1;
  const slash = nextSlash[authorityStart];
  if (slash !== -1 && slash < at) {
    const segment = token.slice(authorityStart, slash);
    if (endsWithPort(segment) || !segment.includes(":")) return -1;
  }

  const hostStart = at + 1;
  const hostTerminator = nextTerminator[hostStart];
  const hostSlash = nextSlash[hostStart];
  let hostEnd = token.length;
  if (hostTerminator !== -1 && hostTerminator < hostEnd) hostEnd = hostTerminator;
  if (hostSlash !== -1 && hostSlash < hostEnd) hostEnd = hostSlash;
  return previousAt[hostEnd];
}

/**
 * Index of the first valid `username:` colon at or after `from` and before
 * `beforeAt`, or -1. A colon is valid when a non-empty username run precedes it
 * and it is not the `://` scheme separator.
 */
function findFirstValidColon(token, from, beforeAt) {
  let runStart = from;
  for (let index = from; index < beforeAt; index++) {
    const code = token.charCodeAt(index);
    if (code === 58) {
      if (index > runStart && token.slice(index + 1, index + 3) !== SCHEME_SEPARATOR) return index;
      runStart = index + 1;
    } else if (!isUsernameCharCode(code)) {
      runStart = index + 1;
    }
  }
  return -1;
}

function findUsernameStart(token, colon) {
  let start = colon;
  while (start > 0 && isUsernameCharCode(token.charCodeAt(start - 1))) start--;
  return start;
}

function redactToken(token) {
  if (!token.includes("@")) return token;
  if (token.length > MAX_REDACTION_TOKEN_LENGTH) {
    return `[redacted: oversized token ${token.length} chars]`;
  }

  const length = token.length;
  const nextAt = new Int32Array(length + 1);
  const nextTerminator = new Int32Array(length + 1);
  const nextSlash = new Int32Array(length + 1);
  const previousAt = new Int32Array(length + 1);
  nextAt[length] = -1;
  nextTerminator[length] = -1;
  nextSlash[length] = -1;
  for (let index = length - 1; index >= 0; index--) {
    const code = token.charCodeAt(index);
    nextAt[index] = code === 64 ? index : nextAt[index + 1];
    nextTerminator[index] = code === 63 || code === 35 || isWhitespaceCode(code) ? index : nextTerminator[index + 1];
    nextSlash[index] = code === 47 ? index : nextSlash[index + 1];
  }
  previousAt[0] = -1;
  for (let index = 1; index <= length; index++) {
    previousAt[index] = token.charCodeAt(index - 1) === 64 ? index - 1 : previousAt[index - 1];
  }

  const targets = [];
  const coveredAts = new Set();

  // Every `scheme://` in the token, not just the first.
  let searchFrom = 0;
  while (searchFrom + SCHEME_SEPARATOR.length <= length) {
    const scheme = findScheme(token, searchFrom);
    if (!scheme) break;
    const atIndex = findUrlUserinfoEnd(token, scheme.authorityStart, nextAt, nextTerminator, nextSlash, previousAt);
    if (atIndex > scheme.authorityStart) {
      targets.push({ start: scheme.authorityStart, end: atIndex });
      for (let index = scheme.authorityStart; index <= atIndex; index++) {
        if (token.charCodeAt(index) === 64) coveredAts.add(index);
      }
      searchFrom = atIndex + 1;
    } else {
      searchFrom = scheme.authorityStart;
    }
  }

  // All `://` positions, so the schemeless pass can tell that an `@` belongs to
  // a URL path rather than a bare `user:pass@host`.
  const separators = [];
  for (let index = token.indexOf(SCHEME_SEPARATOR); index !== -1; index = token.indexOf(SCHEME_SEPARATOR, index + 1)) {
    separators.push(index);
  }

  // Schemeless `user:pass@host` as adapters print it ("proxy alice:pw@host:3128").
  // Fail closed: a port-less `alice:pw@resolver.internal` is syntactically
  // identical to `note:foo@bar.com`, `time:12:30@x`, `C:\Users\me@host` or
  // `key:value@domain`, so all of them are redacted. Plain e-mails (no colon),
  // `host:port`, IPv6, ssh `user@host` and `git@github.com:` stay intact. One
  // credential is redacted per boundary-delimited segment: the last `@` in the
  // segment terminates the userinfo (a password may hold `@`), and the first
  // valid `username:` colon in the segment starts it. The username run is not
  // bounded by the segment, so a boundary such as `;` can be absorbed:
  // `proxy alice:pw@h1:3128;bob:pw2@h2:3128` over-redacts to
  // `proxy ***@h1:***@h2:3128` (no leak; the first port text is lost).
  let segmentStart = 0;
  let separatorCursor = 0;
  while (segmentStart < length) {
    let segmentEnd = segmentStart;
    while (segmentEnd < length && !isSegmentBoundary(token.charCodeAt(segmentEnd))) segmentEnd++;
    while (separatorCursor < separators.length && separators[separatorCursor] < segmentStart) separatorCursor++;
    let atIndex = previousAt[segmentEnd];
    if (atIndex < segmentStart) atIndex = -1;
    if (atIndex > segmentStart && !coveredAts.has(atIndex)) {
      const separator = separators[separatorCursor];
      if (separator === undefined || separator >= atIndex) {
        const colon = findFirstValidColon(token, segmentStart, atIndex);
        if (colon !== -1) {
          targets.push({ start: findUsernameStart(token, colon), end: atIndex });
        }
      }
    }
    segmentStart = segmentEnd + 1;
  }

  if (targets.length === 0) return token;
  targets.sort((a, b) => a.start - b.start || a.end - b.end);
  const parts = [];
  let cursor = 0;
  for (const target of targets) {
    if (target.start < cursor) continue;
    parts.push(token.slice(cursor, target.start), "***");
    cursor = target.end;
  }
  parts.push(token.slice(cursor));
  return parts.join("");
}

/**
 * Strip `user:pass@` userinfo from URLs inside an error message while keeping
 * the diagnostic text (e.g. "response lost", ECONNREFUSED host:port) intact.
 * Consumer: proxyFetch.js proxy warnings and strictProxy error wrapping.
 */
export function redactUrlCredentials(message) {
  const text = String(message ?? "");
  if (text.length > MAX_REDACTION_MESSAGE_LENGTH) {
    return `[redacted: oversized message ${text.length} chars]`;
  }
  if (!text.includes("@")) return text;
  return text.split(WHITESPACE_SPLIT_PATTERN).map(redactToken).join("");
}

/**
 * A fresh Error carrying only the message, `name` (callers check
 * AbortError/TimeoutError) and a string `code` (ECONNREFUSED…), each redacted.
 * Custom fields and the original stack are dropped; `cause` is recursively
 * redacted so callers reading `error.cause?.code` keep the low-level category.
 * The recursion is bounded by a WeakSet (cycles) and MAX_CAUSE_DEPTH so a
 * self-referential or pathologically long cause cannot throw or recurse forever.
 * Consumer: proxyFetch.js non-strict proxy-capable adapter failures.
 */
export function toCredentialFreeError(error, seen = new WeakSet(), depth = 0) {
  const safe = new Error(redactUrlCredentials(error?.message ?? error));
  if (typeof error?.name === "string") safe.name = redactUrlCredentials(error.name);
  if (typeof error?.code === "string") safe.code = redactUrlCredentials(error.code);
  const cause = error?.cause;
  const causeIsObject = cause !== null && typeof cause === "object";
  if (cause !== undefined && depth < MAX_CAUSE_DEPTH && !(causeIsObject && seen.has(cause))) {
    if (causeIsObject) seen.add(cause);
    safe.cause = toCredentialFreeError(cause, seen, depth + 1);
  }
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
