import { describe, expect, it } from "vitest";

import REGISTRY from "../../open-sse/providers/registry/index.js";
import { buildSearchRequest } from "../../open-sse/handlers/search/callers.js";
import { normalizeSearchResponse } from "../../open-sse/handlers/search/normalizers.js";

const PARAMS = {
  query: "ollama release notes",
  searchType: "web",
  maxResults: 5,
  token: "ollama_test_key",
};

const RESPONSE = {
  results: [
    {
      title: "Release notes",
      url: "https://example.com/notes",
      content: "The release notes body.",
      published_at: "2026-12-01T00:00:00Z",
    },
  ],
};

const registryEntry = (id) => REGISTRY.find((candidate) => candidate.id === id);

describe("ollama web search on the chat provider", () => {
  it("declares webSearch with the shared Ollama search config", () => {
    expect(registryEntry("ollama").serviceKinds).toContain("webSearch");
    expect(registryEntry("ollama").searchConfig).toEqual(registryEntry("ollama-search").searchConfig);
  });

  it("builds the Ollama web_search request for the chat provider", () => {
    const { url, init } = buildSearchRequest({ id: "ollama", ...registryEntry("ollama").searchConfig }, PARAMS);
    expect(url).toBe("https://ollama.com/api/web_search");
    expect(init.headers.Authorization).toBe("Bearer ollama_test_key");
    expect(JSON.parse(init.body)).toEqual({ query: PARAMS.query, max_results: 5 });
  });

  it("normalizes the Ollama response under the chat provider", () => {
    const normalized = normalizeSearchResponse("ollama", RESPONSE, PARAMS.query, "web");
    expect(normalized.totalResults).toBe(1);
    expect(normalized.results[0]).toMatchObject({
      title: "Release notes",
      url: "https://example.com/notes",
      snippet: "The release notes body.",
      citation: { provider: "ollama", rank: 1 },
    });
  });

  it("keeps the ollama-search entry working", () => {
    const normalized = normalizeSearchResponse("ollama-search", RESPONSE, PARAMS.query, "web");
    expect(normalized.results[0].citation.provider).toBe("ollama-search");
  });
});
