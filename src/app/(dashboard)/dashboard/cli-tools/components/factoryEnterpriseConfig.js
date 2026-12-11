export const DROID_ENTERPRISE_KEY_ENV = "NINEROUTER_API_KEY";

export const DROID_ENTERPRISE_PROTOCOLS = [
  { provider: "anthropic", label: "Anthropic Messages", suffix: "" },
  { provider: "openai", label: "OpenAI Responses", suffix: "/v1" },
  { provider: "generic-chat-completion-api", label: "OpenAI Chat Completions", suffix: "/v1" },
];

const COMBO_NAME = /^[a-zA-Z0-9_.-]+$/;
const ENV_REFERENCE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;
const CREDENTIAL_NAME = /authorization|cookie|(?:api|auth|access)[-_]?key|signature|token|secret|password|(?:^|[-_])(?:auth|sig|key|credentials?)(?:$|[-_])/i;
const ABSOLUTE_HELPER_PATH = /^(?:\/[\w./-]+|[a-z]:[\\/][\w./\\-]+)$/i;
const API_ROUTE = /\/v1(?:\/|$)|\/(?:chat\/completions|responses|messages|models|embeddings|audio\/[^/]+|images\/[^/]+)\/?$/i;

/** Match the chat combos offered by the gateway without changing their API names. */
export function listDroidEnterpriseCombos(combos) {
  return [...new Set(combos.filter((combo) =>
    typeof combo?.name === "string" && COMBO_NAME.test(combo.name) &&
    (combo.kind == null || combo.kind === "chat") &&
    Array.isArray(combo.models) && combo.models.length > 0
  ).map(({ name }) => name))];
}

function parseGatewayBase(value) {
  if (typeof value !== "string" || !/^https:\/\//i.test(value.trim()) || /[?#]/.test(value)) return null;
  try {
    const url = new URL(value.trim());
    if (url.username || url.password) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

function gatewayRoot(value) {
  const base = parseGatewayBase(value);
  if (!base) throw new Error("Enter an HTTPS gateway URL without credentials, query parameters, or a fragment.");
  const root = base.replace(/\/v1$/, "");
  const { hostname, pathname } = new URL(root);
  let path;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    throw new Error("Enter a valid HTTPS gateway URL.");
  }
  const localHost = /(?:^|\.)localhost\.?$/i.test(hostname) ||
    /^(?:127\.|0\.0\.0\.0$|\[::(?:1|(?:ffff:)?7f[\da-f]{2}:[\da-f]+)?\]$)/i.test(hostname);
  if (localHost || API_ROUTE.test(path)) {
    throw new Error("Enter a gateway URL reachable by Droid hosts, without a full API route.");
  }
  return root;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isEnvReference(value) {
  return typeof value === "string" && ENV_REFERENCE.test(value);
}

function hasUrlCredentials(value) {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return Boolean(url.username || url.password) ||
      [...url.searchParams].some(([name, value]) => CREDENTIAL_NAME.test(name) && !isEnvReference(value));
  } catch {
    return false;
  }
}

function parseCurrentSettings(raw) {
  let settings;
  try {
    settings = JSON.parse(raw);
  } catch {
    throw new Error("Paste valid JSON from Factory Raw Configuration.");
  }
  if (!isObject(settings) || Object.hasOwn(settings, "settings") || Object.hasOwn(settings, "revision")) {
    throw new Error("Paste the Raw Configuration settings object, not an API response.");
  }
  if (Object.hasOwn(settings, "customModels") && !Array.isArray(settings.customModels)) {
    throw new Error("Raw Configuration customModels must be an array.");
  }
  const ids = new Set();
  for (const model of settings.customModels || []) {
    if (!isObject(model) || typeof model.id !== "string" || !model.id.trim()) {
      throw new Error("Each existing custom model needs an explicit ID to merge safely.");
    }
    if (ids.has(model.id)) throw new Error("Raw Configuration contains a duplicate ID.");
    ids.add(model.id);
    // A shell command can conceal a token. Only retain existing bare executable paths.
    if (Object.hasOwn(model, "apiKeyHelper") &&
        (typeof model.apiKeyHelper !== "string" ||
         model.apiKeyHelper.trim() !== model.apiKeyHelper ||
         !ABSOLUTE_HELPER_PATH.test(model.apiKeyHelper))) {
      throw new Error("Raw Configuration contains an inline credential helper. Clear the pasted JSON to copy a snippet instead.");
    }
    if ((Object.hasOwn(model, "apiKey") && !isEnvReference(model.apiKey)) ||
        Object.entries(model.extraHeaders || {}).some(([name, value]) =>
          CREDENTIAL_NAME.test(name) && !isEnvReference(value)) ||
        hasUrlCredentials(model.baseUrl)) {
      throw new Error("Raw Configuration contains literal credentials in a custom model. Use a snippet or replace them in Factory first.");
    }
  }
  return settings;
}

function keepExistingModel(existingModels, name, provider, root) {
  const matches = existingModels.filter((model) => {
    const protocol = DROID_ENTERPRISE_PROTOCOLS.find((option) => option.provider === model.provider);
    return model.model === name && protocol && parseGatewayBase(model.baseUrl) === root + protocol.suffix;
  });
  const candidates = provider ? matches.filter((model) => model.provider === provider) : matches;
  if (candidates.length > 1) throw new Error(`Multiple existing models match ${name}. Resolve them in Factory first.`);
  if (matches.length && !candidates.length) {
    throw new Error(`${name} already uses a different protocol in Factory. Keep it or edit it in Factory.`);
  }
  return candidates[0];
}

/**
 * Prepare Factory org JSON without modifying the input or reading credentials.
 * The merge is add-only so a re-export cannot change an org policy or model ID.
 * Tests cover malformed imports, ID conflicts, transport paths, and no-op merges.
 */
export function buildDroidEnterpriseConfig({ gatewayUrl, selections, currentJson = "" }) {
  if (!selections.length) throw new Error("Select at least one chat combo.");
  const root = gatewayRoot(gatewayUrl);
  const merged = Boolean(currentJson.trim());
  const settings = merged ? parseCurrentSettings(currentJson) : {};
  const existingModels = settings.customModels || [];
  const existingIds = new Set(existingModels.map(({ id }) => id));
  const additions = new Map();
  const keptIds = new Set();

  for (const { name, provider } of selections) {
    if (typeof name !== "string" || !COMBO_NAME.test(name)) throw new Error("Select a valid chat combo.");
    const matching = keepExistingModel(existingModels, name, provider, root);
    if (matching) {
      keptIds.add(matching.id);
      continue;
    }
    const protocol = DROID_ENTERPRISE_PROTOCOLS.find((option) => option.provider === provider);
    if (!protocol) throw new Error(`Choose a protocol for ${name}.`);

    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (!slug) throw new Error(`Cannot generate a stable ID for ${name}. Rename the combo before exporting.`);
    const id = `custom:9router-${slug}`;
    if (additions.has(id)) throw new Error(`Two selected combos generate the same ID: ${id}.`);
    if (existingIds.has(id)) throw new Error(`${id} is already in use. Resolve the ID in Factory before merging.`);
    additions.set(id, {
      id,
      model: name,
      displayName: `${name} · 9Router`,
      baseUrl: root + protocol.suffix,
      provider,
      apiKey: "${" + DROID_ENTERPRISE_KEY_ENV + "}",
    });
  }

  return {
    settings: { ...settings, customModels: [...existingModels, ...additions.values()] },
    addedIds: [...additions.keys()],
    keptIds: [...keptIds],
    merged,
  };
}
