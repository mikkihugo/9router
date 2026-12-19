// OLLAMA SERVER (role 2 of the map at the top of open-sse/services/ollamaServer.js):
// model details for POST /api/show and the /api/tags details block.
// OLLAMA SERVER side (the gateway answers as an Ollama server; not Ollama Cloud, see
// ollamaCloudModels.js, and not the ollama-local provider): the model details for
// Ollama-compatible model details (POST /api/show and the details block of
// /api/tags), built from the entries of 9router's own /v1/models list. Only what
// the gateway really knows is filled in: the context window and the capabilities.
// Fields Ollama defines but a gateway cannot know (size, digest, quantization) are
// empty strings, which is what Ollama itself returns for an unknown value.

const DEFAULT_FAMILY = "9router";
const LATEST_TAG_SUFFIX = ":latest";

// Provider prefix of a "provider/model" id; combos and bare ids have none.
export function familyOfModelId(id) {
  const slash = id.indexOf("/");
  return slash > 0 ? id.slice(0, slash) : DEFAULT_FAMILY;
}

export function toOllamaDetails(entry) {
  const family = familyOfModelId(entry.id);
  return {
    parent_model: "",
    format: "",
    family,
    families: [family],
    parameter_size: "",
    quantization_level: "",
  };
}

function toIsoOrEmpty(createdSeconds) {
  if (!Number.isFinite(createdSeconds)) return "";
  const date = new Date(createdSeconds * 1000);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function contextLengthOf(entry) {
  const candidates = [entry.context_length, entry.capabilities?.contextWindow, entry.max_context_length];
  return candidates.find((value) => Number.isFinite(value) && value > 0);
}

// Ollama capability names: completion, tools, vision, thinking.
function capabilityNamesOf(entry) {
  const capabilities = entry.capabilities || {};
  const names = ["completion"];
  if (capabilities.tools === true) names.push("tools");
  if (capabilities.vision === true) names.push("vision");
  if (capabilities.reasoning === true) names.push("thinking");
  return names;
}

// Find the list entry a client asked for. Ollama clients append ":latest" to a bare
// name, so an exact id wins and the stripped name is the fallback.
export function findModelEntry(models, requestedName) {
  if (typeof requestedName !== "string" || !requestedName) return null;
  const list = Array.isArray(models) ? models.filter((model) => typeof model?.id === "string") : [];
  const exact = list.find((model) => model.id === requestedName);
  if (exact) return exact;
  if (!requestedName.endsWith(LATEST_TAG_SUFFIX)) return null;
  const bareName = requestedName.slice(0, -LATEST_TAG_SUFFIX.length);
  return list.find((model) => model.id === bareName) || null;
}

// Ollama /api/show: context length is read by clients from model_info under
// "<architecture>.context_length".
// The other fields follow Ollama's OpenAPI ShowResponse. A gateway cannot know
// renderer, parser, template_source or licenses, so they are empty, never invented.
export function toOllamaShow(entry) {
  const details = toOllamaDetails(entry);
  const modelInfo = { "general.architecture": details.family };
  const contextLength = contextLengthOf(entry);
  if (contextLength !== undefined) modelInfo[`${details.family}.context_length`] = contextLength;
  return {
    modelfile: "",
    parameters: "",
    template: "",
    renderer: "",
    parser: "",
    template_source: "none",
    license: "",
    licenses: [],
    modified_at: toIsoOrEmpty(entry.created),
    details,
    model_info: modelInfo,
    capabilities: capabilityNamesOf(entry),
  };
}
