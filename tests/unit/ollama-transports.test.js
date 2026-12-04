import { describe, expect, it } from "vitest";

import { PROVIDERS } from "../../open-sse/config/providers.js";
import { getProviderModels } from "../../open-sse/config/providerModels.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { resolveTransport } from "../../open-sse/services/provider.js";

const MODEL = getProviderModels("ollama")[0].id;

describe("Ollama Cloud multi-endpoint transports", () => {
  it("declares chat and responses transports on the OpenAI-compatible host", () => {
    const byFormat = new Map(PROVIDERS.ollama.transports.map((t) => [t.format, t]));
    expect(byFormat.get("openai").baseUrl).toBe("https://ollama.com/v1/chat/completions");
    expect(byFormat.get("openai-responses").baseUrl).toBe("https://ollama.com/v1/responses");
    expect(resolveTransport("ollama", "openai").format).toBe("openai");
    expect(resolveTransport("ollama", "openai-responses").format).toBe("openai-responses");
  });

  it("keeps the native Ollama transport as the provider default", () => {
    expect(PROVIDERS.ollama.baseUrl).toBe("https://ollama.com/api/chat");
    expect(PROVIDERS.ollama.format).toBe("ollama");
  });

  it("builds both endpoints with bearer auth", () => {
    const executor = new DefaultExecutor("ollama");
    for (const format of ["openai", "openai-responses"]) {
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
