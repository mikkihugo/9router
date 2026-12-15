import { OLLAMA_WEB_SEARCH_CONFIG } from "./ollama-search.js";

export default {
  id: "ollama",
  priority: 30,
  hasFree: true,
  alias: "ollama",
  display: {
    name: "Ollama Cloud",
    icon: "cloud",
    color: "#ffffffff",
    textIcon: "OL",
    website: "https://ollama.com",
    notice: {
      text: "Cloud usage is billed through Ollama. Check your account for included credits and request limits.",
      apiKeyUrl: "https://ollama.com/settings/keys",
    },
  },
  category: "freeTier",
  authType: "apikey",
  authModes: ["apikey"],
  transport: {
    baseUrl: "https://ollama.com/v1/responses",
    validateUrl: "https://ollama.com/api/tags",
    format: "openai-responses",
  },
  // Responses is the default. Explicit endpoints retain the client's wire format.
  transports: [
    {
      format: "openai",
      baseUrl: "https://ollama.com/v1/chat/completions",
      clientPathSuffix: "/chat/completions",
      auth: { combined: true, header: "Authorization", scheme: "bearer" },
    },
    {
      format: "openai-responses",
      baseUrl: "https://ollama.com/v1/responses",
      auth: { combined: true, header: "Authorization", scheme: "bearer" },
    },
    {
      format: "claude",
      baseUrl: "https://ollama.com/v1/messages",
      clientPathSuffix: "/v1/messages",
      auth: { combined: true, header: "Authorization", scheme: "bearer", anthropicVersion: true },
    },
  ],
  models: [
    { id: "ergo", name: "Ergo" },
    { id: "inkling-2-small", name: "Inkling 2 Small" },
    { id: "hy4", name: "HY4" },
    { id: "glm-5.4", name: "GLM 5.4" },
    { id: "glm-5.2", name: "GLM 5.2" },
    { id: "glm-5.3", name: "GLM 5.3" },
    { id: "glm-5.3-flash", name: "GLM 5.3 Flash" },
    { id: "gpt-oss:20b", name: "GPT OSS 20B" },
    { id: "gpt-oss:120b", name: "GPT OSS 120B" },
    { id: "beam", name: "Beam" },
    { id: "kimi-k2.6", name: "Kimi K2.6" },
    { id: "kimi-k2.7-code", name: "Kimi K2.7 Code" },
    { id: "kimi-k3", name: "Kimi K3" },
    { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro" },
    { id: "minimax-m3", name: "MiniMax M3" },
    { id: "minimax-m3.1-flash", name: "MiniMax M3.1 Flash" },
    { id: "mistral-large-4", name: "Mistral Large 4" },
    { id: "mimo-v2.6-flash", name: "MiMo V2.6 Flash" },
    { id: "mimo-v2.6-pro", name: "MiMo V2.6 Pro" },
    { id: "muse-spark-open", name: "Muse Spark Open" },
    { id: "nemotron-3-super", name: "Nemotron 3 Super" },
    { id: "nemotron-3-ultra", name: "Nemotron 3 Ultra" },
    { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
    { id: "deepseek-v4.1-flash:1017", name: "DeepSeek V4.1 Flash 1017" },
    { id: "deepseek-v4-pro:0813", name: "DeepSeek V4 Pro 0813" },
    { id: "gemma4:31b", name: "Gemma4 31B" },
    { id: "clef:27b", name: "Clef 27B", kind: "systemone" },
  ],
  serviceKinds: ["llm", "webFetch", "systemone", "webSearch"],
  // Same Ollama web_search API as the ollama-search entry, served by this
  // connection's key, like MiniMax, Kimi and xAI serve search from their
  // chat provider.
  searchConfig: { ...OLLAMA_WEB_SEARCH_CONFIG },
  systemoneConfig: {
    baseUrl: "https://ollama.com/v1/systemone",
    authType: "apikey",
    authHeader: "bearer",
  },
  fetchConfig: {
    baseUrl: "https://ollama.com/api/web_fetch",
    method: "POST",
    authType: "apikey",
    authHeader: "bearer",
    formats: ["markdown"],
    maxCharacters: 200000,
    timeoutMs: 30000,
  },
  features: {
    usage: true,
    usageApikey: true,
  },
};
