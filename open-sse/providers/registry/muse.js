// Muse (Meta Model API) — dual auth (same pattern as kimi):
//   oauth  = Muse Code subscription (Meta account device code, mints an LLM|… key)
//   apikey = pay-as-you-go Model API key from dev.meta.ai
// Transport is shared; oauth accounts get x-api-version via the museHeaders hook.
// Meta issues no refresh token for the subscription flow → re-login on 401.
export default {
  id: "muse",
  priority: 120,
  alias: "muse",
  aliases: [
    "muse-ai",
    "meta-model-api",
    "muse-code",
    "muse-subscription",
  ],
  uiAlias: "muse",
  display: {
    name: "Muse (Meta Model API)",
    icon: "auto_awesome",
    color: "#0866FF",
    textIcon: "MU",
    website: "https://muse.ai",
    notice: {
      text: "Sign in with your Meta account (Muse Code subscription), paste a Model API key from dev.meta.ai, or add a keyless Local Muse Code CLI connection that drives your signed-in `muse` CLI via @muse-code/sdk (text-only). Subscription keys are minted per account; Meta may train on contributor-tier data.",
      apiKeyUrl: "https://dev.meta.ai",
      signupUrl: "https://muse.ai",
    },
  },
  category: "oauth",
  authModes: ["oauth", "apikey", "muse-cli"],
  hasOAuth: true,
  transport: {
    baseUrl: "https://api.meta.ai/v1/chat/completions",
    validateUrl: "https://api.meta.ai/v1/models",
    modelsUrl: "https://api.meta.ai/v1/models",
    auth: { combined: true, header: "Authorization", scheme: "bearer", hooks: ["museHeaders"] },
    quirks: {
      // Meta's Responses API rejects a fixed set of reserved built-in tool names
      // on Muse Code subscription keys with 403 client_attestation_denied.
      // Alias only those names — MUSE_CODE_RESERVED_TOOL_NAMES in
      // translator/concerns/toolNamePrefix.js, the union of OmniRoute PR #18720
      // and BlockedPath/pi-meta-oauth #37/#39/#41.
      toolNamePrefix: "_",
    },
  },
  // Multi-endpoint: Meta accepts Chat Completions and Responses wire formats on
  // the same key (https://dev.meta.ai/docs/protocols). Muse Spark reasoning
  // (incl. encrypted_content replay) only round-trips on Responses, so models
  // pin targetFormat there.
  //
  // Provider-wide default: every muse id rides /responses, listed or not. Meta
  // answers 403 client_attestation_denied on Chat Completions for Muse Code
  // subscription keys, so an id the registry does not list (muse-wonder-*, a
  // live-catalog id, a user-added id) must not inherit the client's format.
  defaultTargetFormat: "openai-responses",
  transports: [
    {
      format: "openai",
      baseUrl: "https://api.meta.ai/v1/chat/completions",
      auth: { combined: true, header: "Authorization", scheme: "bearer", hooks: ["museHeaders"] },
    },
    {
      format: "openai-responses",
      baseUrl: "https://api.meta.ai/v1/responses",
      auth: { combined: true, header: "Authorization", scheme: "bearer", hooks: ["museHeaders"] },
      // Strict Responses API: rejects top-level reasoning_effort, needs reasoning:{effort,summary}.
      thinkingFormat: "openai-responses",
    },
  ],
  models: [
    { id: "muse-ember-1.1", name: "Muse Ember 1.1", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    { id: "muse-spark-1.3", name: "Muse Spark 1.3", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    { id: "muse-spark-1.2", name: "Muse Spark 1.2", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    { id: "muse-spark-1.1", name: "Muse Spark 1.1", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    { id: "muse-spark-1.3-contributor", name: "Muse Spark 1.3 Contributor", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    { id: "muse-spark-1.2-contributor", name: "Muse Spark 1.2 Contributor", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
  ],
  passthroughModels: true,
  features: {
    // OAuth subscription accounts and keyless `muse-cli` connections read the
    // signed-in local CLI allowance via `muse usage --json` (services/usage/muse.js).
    usage: true,
    usageApikey: true,
  },
  oauth: {
    clientId: "1031625952748946",
    deviceCodeUrl: "https://auth.meta.com/oidc/device/authorization/",
    tokenUrl: "https://auth.meta.com/oidc/device/token/",
  },
};
