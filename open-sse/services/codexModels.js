import codexProvider from "../providers/registry/codex.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";

const { cliVersion, headers } = codexProvider.transport;
const MODELS_URL = `https://chatgpt.com/backend-api/codex/models?client_version=${cliVersion}`;

export async function resolveCodexModels(connection, {
  fetchFn = proxyAwareFetch,
  proxyOptions,
  signal,
} = {}) {
  const { accessToken } = connection;
  if (!accessToken) return { error: "No valid token found", status: 401 };

  const { workspaceId, chatgptAccountId, accountId } = connection.providerSpecificData || {};
  const workspace = workspaceId || chatgptAccountId || accountId;
  const request = () => fetchFn(MODELS_URL, {
    headers: {
      ...headers,
      Accept: "application/json",
      Authorization: `Bearer ${accessToken}`,
      ...(typeof workspace === "string" && workspace ? { "ChatGPT-Account-ID": workspace } : {}),
    },
    cache: "no-store",
    signal: signal || AbortSignal.timeout(5000),
  }, proxyOptions);

  try {
    const response = await request();
    if (!response.ok) {
      return { models: [], warning: `Codex model discovery failed (HTTP ${response.status})` };
    }

    const data = await response.json();
    const rows = Array.isArray(data) ? data : data?.data ?? data?.models ?? data?.results;
    const models = Array.isArray(rows) ? rows.flatMap((model) => {
      const id = model?.id || model?.slug || model?.model || model?.name;
      if (typeof id !== "string" || !id) return [];
      const name = model.display_name || model.displayName || model.name || id;
      return [{ ...model, id, name }];
    }) : [];
    return models.length ? { models } : { models, warning: "Codex returned no selectable models." };
  } catch {
    return { models: [], warning: "Codex model discovery failed." };
  }
}
