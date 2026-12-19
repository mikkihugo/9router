import { AI_PROVIDERS } from "@/shared/constants/providers";

// Usage credentials (registry `usageCredential`) are write-only: the API never
// returns a stored value to the browser, so the dashboard cannot tell "not set"
// from "hidden" and cannot send back what the server already stores.
//
// Two rules follow from that and live here so the API and the dashboard agree:
//   - A blank credential field means "keep the value the server already stores",
//     never "erase it".
//   - The required credential fields are checked on the merged credential, so
//     only the server — the side that sees the stored value — can tell whether
//     the credential is complete.

function usageCredentialFields(provider) {
  return AI_PROVIDERS[provider]?.usageCredential?.fields || [];
}

function describeMissingFields(fields) {
  const labels = fields.map((field) => field.label);
  const subject = labels.length === 1
    ? labels[0]
    : `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
  return `${subject} ${labels.length === 1 ? "is" : "are"} required.`;
}

/**
 * Resolve a usage-credential update against the stored credential.
 *
 * Returns the incoming values with blank credential fields dropped, plus the
 * error the update must fail with (null when the update is valid). A blank
 * field keeps the stored value; the required fields are then checked on the
 * merged credential, so a stored value satisfies them and a workspace-only
 * update on a connection that already holds a control key stays valid.
 *
 * An update that does not touch a credential field is never checked: renaming a
 * connection must not be blocked by a credential the account never had.
 */
export function resolveUsageCredentialUpdate(provider, stored, incoming) {
  const fields = usageCredentialFields(provider);
  const storedData = stored || {};
  const patch = { ...(incoming || {}) };
  let addressed = false;

  for (const field of fields) {
    if (!Object.hasOwn(patch, field.key)) continue;
    addressed = true;
    const typed = patch[field.key] == null ? "" : String(patch[field.key]).trim();
    if (!typed) {
      // Blank means "keep the saved credential": the browser never receives the
      // stored value, so an empty field cannot mean "erase it". A null is
      // blank for the same reason — it carries no value to store.
      delete patch[field.key];
    }
  }

  if (!addressed) return { patch, error: null };

  const merged = { ...storedData, ...patch };
  const missing = fields.filter(
    (field) => field.required && !String(merged[field.key] ?? "").trim(),
  );
  if (!missing.length) return { patch, error: null };

  return { patch, error: describeMissingFields(missing) };
}
