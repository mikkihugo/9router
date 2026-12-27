import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-refresh-"));
process.env.DATA_DIR = dataDir;

afterEach(() => vi.unstubAllGlobals());

it.each([
  ["openai", (models) => ({ data: models })],
  ["longcat", (models) => ({ data: models })],
  ["agnes", (models) => ({ data: models })],
  ["clinepass", (models) => ({ clinePass: models })],
  ["minimax-code-global", (models) => ([{
    providers: [{
      providerId: "minimax",
      config: { models: Object.fromEntries(models.map(({ id, name }) => [id, { name }])) },
    }],
  }])],
])("replaces %s discoveries, keeps the last good list on failure, and persists empty catalogs", async (provider, response) => {
  const { createProviderConnection, readProviderCatalogs } = await import("@/lib/db/repos/connectionsRepo.js");
  const { POST: refresh } = await import("@/app/api/providers/[id]/models/route.js");
  const { catalogModelsByProvider } = await import("@/shared/utils/selectableModels.js");
  const { getProviderAlias } = await import("@/shared/constants/providers.js");
  const { addCustomModel } = await import("@/lib/db/repos/aliasRepo.js");
  const { buildModelsList } = await import("@/app/api/v1/models/route.js");

  const alias = getProviderAlias(provider);
  const credentials = provider === "clinepass"
    ? { authType: "oauth", accessToken: "fixture" }
    : { authType: "apikey", apiKey: "fixture" };
  const connection = await createProviderConnection({ provider, name: "Test", ...credentials });
  await addCustomModel({ providerAlias: alias, id: "custom-model", name: "Custom model" });
  const called = () => refresh(new Request("http://localhost", { method: "POST" }), {
    params: Promise.resolve({ id: connection.id }),
  }).then((res) => res.json());
  const fixture = vi.fn();
  vi.stubGlobal("fetch", fixture);
  const include = (models) => fixture.mockImplementation(async () => Response.json(response(models)));
  const ids = (models) => models.map(({ id }) => id).sort();
  const first = [
    { id: "MiniMax-M3", name: "Old" },
    { id: "MiniMax-M4", name: "Initial name" },
  ];
  include(first);
  expect(ids((await called()).models)).toEqual(["MiniMax-M3", "MiniMax-M4"]);
  include([{ id: "MiniMax-M4", name: "Updated name" }, { id: "MiniMax-New", name: "New" }]);
  const refreshed = await called();
  expect(ids(refreshed.models)).toEqual(["MiniMax-M4", "MiniMax-New"]);
  expect(refreshed.models.find(({ id }) => id === "MiniMax-M4").name).toBe("Updated name");

  fixture.mockImplementation(async () => Response.json({ error: "malformed catalog" }));
  const failed = await called();
  expect(failed.warning).toContain("last saved list");
  expect(ids(failed.models)).toEqual(["MiniMax-M4", "MiniMax-New"]);

  include([]);
  expect((await called()).models).toEqual([]);
  const stored = catalogModelsByProvider(await readProviderCatalogs(new Set([provider])));
  expect(stored).toEqual({ [provider]: [] });
  const visible = (await buildModelsList(["llm"])).map(({ id }) => id);
  expect(visible).toContain(`${alias}/custom-model`);
  expect(visible).not.toContain(`${alias}/MiniMax-M3`);
}, 20000);

it("keeps Agnes media and System One models out of the chat catalog", async () => {
  const { discoverConnectionModels } = await import("@/lib/modelCatalog/discovery.js");
  vi.stubGlobal("fetch", async () => Response.json({
    data: [
      { id: "agnes-3.0-pro" },
      { id: "agnes-image-2.5-flash" },
      { id: "agnes-video-3.0-preview" },
      { id: "agnes-sys1-1.0" },
    ],
  }));
  const { models } = await discoverConnectionModels({ provider: "agnes", apiKey: "fixture" });
  expect(models.map(({ id, kind }) => [id, kind || "llm"])).toEqual([
    ["agnes-3.0-pro", "llm"],
    ["agnes-image-2.5-flash", "image"],
    ["agnes-video-3.0-preview", "video"],
    ["agnes-sys1-1.0", "systemone"],
  ]);
});
