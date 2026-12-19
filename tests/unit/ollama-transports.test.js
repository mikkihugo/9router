import { describe, expect, it } from "vitest";

import { PROVIDERS } from "../../open-sse/config/providers.js";
import { getProviderModels } from "../../open-sse/config/providerModels.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { resolveTransport } from "../../open-sse/services/provider.js";

const MODEL = getProviderModels("ollama")[0].id;

describe("Ollama Cloud keeps the native route and adds the /v1 formats as transports", () => {
  it("stays native by default, like upstream", () => {
    expect(PROVIDERS.ollama.baseUrl).toBe("https://ollama.com/api/chat");
    expect(PROVIDERS.ollama.format).toBe("ollama");
  });

  it("declares chat, Responses and Claude transports on the OpenAI-compatible host", () => {
    expect(resolveTransport("ollama", "openai").baseUrl).toBe("https://ollama.com/v1/chat/completions");
    expect(resolveTransport("ollama", "openai-responses").baseUrl).toBe("https://ollama.com/v1/responses");
    expect(resolveTransport("ollama", "claude").baseUrl).toBe("https://ollama.com/v1/messages");
  });

  it("falls through to the native route for a format without a transport", () => {
    expect(resolveTransport("ollama", "gemini")).toBeNull();
  });

  it("builds each /v1 endpoint with bearer auth", () => {
    const executor = new DefaultExecutor("ollama");
    for (const format of ["openai", "openai-responses", "claude"]) {
      const runtimeTransport = resolveTransport("ollama", format);
      const url = executor.buildUrl(MODEL, false, 0, { runtimeTransport });
      const headers = executor.buildHeaders(
        { apiKey: "ollama-test-key", runtimeTransport, providerSpecificData: {} },
        false,
        url,
        MODEL,
      );
      expect(url).toBe(runtimeTransport.baseUrl);
      expect(headers.Authorization).toBe("Bearer ollama-test-key");
    }
  });
});
