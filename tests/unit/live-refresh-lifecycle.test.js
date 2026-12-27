import { expect, it, vi } from "vitest";
import { getProviderCatalog } from "../../src/lib/modelCatalog/sync.js";
import { normalizeCatalog } from "../../src/lib/modelCatalog/discovery.js";

const state = vi.hoisted(() => ({
  saved: new Map(), discover: vi.fn(),
  connection: { provider: "github", id: "fixture", accessToken: "fixture",
    providerSpecificData: { enabledModels: ["kept"], disabledModels: ["new"] } },
}));
vi.mock("@/lib/db/repos/connectionsRepo.js", () => ({
  getProviderConnections: async () => [state.connection],
  readProviderCatalogs: async () => state.saved,
  saveProviderCatalog: async (_, entry) => { state.saved.set(entry.provider, entry); return true; },
}));
vi.mock("../../src/lib/modelCatalog/discovery.js", async original => ({
  ...await original(), discoverConnectionModels: state.discover,
}));

it("replaces a successful snapshot once, retaining explicit settings and current facts", async () => {
  const settings = structuredClone(state.connection.providerSpecificData);
  const old = normalizeCatalog("github", [{ id: "removed" }, { id: "kept", thinking_levels: ["high"] }]);
  state.saved.set("github", { models: old, syncedAt: Date.now() });
  const models = normalizeCatalog("github", [{ id: "kept", thinking_levels: [] }, { id: "new" }]);
  state.discover.mockResolvedValueOnce({ models });
  const refresh = () => getProviderCatalog("github", true);
  const [a, b] = await Promise.all([refresh(), refresh()]);
  expect(a).toBe(b);
  expect(state.discover).toHaveBeenCalledTimes(1);
  expect(a.models.map(m => m.id).sort()).toEqual(["kept", "new"]);
  expect(a.models.find(m => m.id === "kept").reported.thinkingLevels).toEqual([]);
  expect(state.connection.providerSpecificData).toEqual(settings);
  expect((await getProviderCatalog("github")).models).toEqual(models);
  expect(state.discover).toHaveBeenCalledTimes(1);
});

it.each(["empty", "malformed", "timeout", "partial"])("keeps last-good facts on %s discovery", async mode => {
  const models = normalizeCatalog("github", [{ id: "stable", thinking_levels: ["low"] }]);
  const old = { models, syncedAt: 1 };
  state.saved.set("github", old);
  if (mode === "timeout") state.discover.mockRejectedValueOnce(new Error("timeout"));
  else if (mode === "partial") state.discover.mockResolvedValueOnce({ models: [{ id: "other" }], warning: "partial" });
  else state.discover.mockResolvedValueOnce({ models: normalizeCatalog("github", mode === "empty" ? [] : [null, {}, { id: " " }]) });
  const result = await getProviderCatalog("github", true);
  expect(result.warning).toBeTruthy();
  expect(result.models).toEqual(models);
  expect(state.saved.get("github")).toBe(old);
});
