// The dashboard provider page renders the live per-connection catalog for the
// providers in LIVE_MODEL_CATALOG_PROVIDERS and falls back to the curated rows
// when the fetch fails. The page carries that decision in its own module, so
// this test drives the page code path — not the API route.
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  LIVE_MODEL_CATALOG_PROVIDERS,
  loadLiveCatalog,
  selectModelRows,
  usesLiveModelCatalog,
} from "@/app/(dashboard)/dashboard/providers/[id]/liveModelCatalog.js";

const CURATED_ROWS = [{ id: "grok-4.7" }, { id: "grok-3" }];
const LIVE_ROWS = [{ id: "grok-4.7" }, { id: "grok-4.20-multi-agent-0309" }];

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json" },
});

describe("dashboard provider page live catalog", () => {
  it("test_provider_when_xai_is_asked_uses_the_live_catalog_path", () => {
    expect(usesLiveModelCatalog("xai")).toBe(true);
    expect(LIVE_MODEL_CATALOG_PROVIDERS.has("xai")).toBe(true);
  });

  it("test_page_when_xai_is_asked_fetches_the_live_catalog_of_the_connection", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ models: LIVE_ROWS }));
    const { models, warning } = await loadLiveCatalog({ providerId: "xai", connectionId: "conn-1", fetchImpl });

    expect(fetchImpl.mock.calls[0][0]).toBe("/api/providers/conn-1/models");
    expect(models).toEqual(LIVE_ROWS);
    expect(warning).toBeNull();
  });

  it("test_rows_when_the_live_catalog_arrives_render_the_live_rows", () => {
    const rows = selectModelRows({ providerId: "xai", liveModels: LIVE_ROWS, curatedRows: CURATED_ROWS });
    expect(rows).toEqual(LIVE_ROWS);
    expect(rows.map((model) => model.id)).not.toContain("grok-3");
  });

  it("test_rows_when_the_live_catalog_fails_render_the_curated_rows", async () => {
    const fetchImpl = vi.fn(async () => { throw new Error("network down"); });
    const { models, warning } = await loadLiveCatalog({ providerId: "xai", connectionId: "conn-1", fetchImpl });

    expect(models).toEqual([]);
    expect(warning).toBeTruthy();
    const rows = selectModelRows({ providerId: "xai", liveModels: models, curatedRows: CURATED_ROWS });
    expect(rows).toEqual(CURATED_ROWS);
    expect(rows.map((model) => model.id)).toContain("grok-3");
  });

  it("test_rows_when_the_live_catalog_answers_without_models_render_the_curated_rows", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ models: [], warning: "xAI model discovery failed (403)" }));
    const { models, warning } = await loadLiveCatalog({ providerId: "xai", connectionId: "conn-1", fetchImpl });

    expect(models).toEqual([]);
    expect(warning).toContain("403");
    expect(selectModelRows({ providerId: "xai", liveModels: models, curatedRows: CURATED_ROWS })).toEqual(CURATED_ROWS);
  });

  it("test_rows_when_the_provider_has_no_live_catalog_always_render_the_curated_rows", () => {
    const rows = selectModelRows({ providerId: "openai", liveModels: LIVE_ROWS, curatedRows: CURATED_ROWS });
    expect(rows).toEqual(CURATED_ROWS);
  });

  it("test_page_source_when_inspected_is_wired_to_the_live_catalog_module", () => {
    const page = readFileSync(
      new URL("../../src/app/(dashboard)/dashboard/providers/[id]/page.js", import.meta.url),
      "utf8",
    );
    expect(page).toContain("./liveModelCatalog");
    expect(page).toContain("selectModelRows");
    expect(page).toContain("loadLiveCatalog");
  });

  it("test_page_source_when_the_connection_changes_clears_live_rows_before_the_refetch", () => {
    // The effect cannot be rendered here (no DOM test environment), so this
    // guards its source: the previous account's rows and warning are cleared
    // synchronously, before loadLiveCatalog resolves for the new connection.
    const page = readFileSync(
      new URL("../../src/app/(dashboard)/dashboard/providers/[id]/page.js", import.meta.url),
      "utf8",
    );
    const effect = page.slice(page.indexOf("usesLiveModelCatalog(providerId)) return;"));
    const clearAt = effect.indexOf('if (providerId === "ollama" || providerId === "xai") setLiveModels([]);');
    const loadAt = effect.indexOf("loadLiveCatalog({ providerId, connectionId: connection.id })");
    const warningAt = effect.indexOf("if (surfacesWarning) setLiveModelsError(null);", clearAt);
    expect(clearAt).toBeGreaterThan(-1);
    expect(clearAt).toBeLessThan(loadAt);
    expect(warningAt).toBeGreaterThan(-1);
    expect(warningAt).toBeLessThan(loadAt);
    expect(effect).toMatch(/if \(!connection\?\.id\) \{\s*setLiveModels\(\[\]\);/);
  });

  it("keeps Ollama live-only rows empty when its catalog has no models", () => {
    expect(selectModelRows({ providerId: "ollama", liveModels: [], curatedRows: CURATED_ROWS })).toEqual([]);
  });

});
