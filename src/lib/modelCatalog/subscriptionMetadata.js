function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

// Observed subscription metadata for the models that must remain usable when
// discovery times out. Live values take precedence when available.
const verifiedFallbacks = new Map([
  ["codex/gpt-reserve", { capabilities: { contextWindow: 272000 }, maxContextWindow: 872000 }],
  ["grok-cli/grok-4.7", { capabilities: { contextWindow: 256000 }, contextWindows: [256000, 500000] }],
]);

export function withSubscriptionFallback(providerId, modelId, metadata) {
  const fallback = verifiedFallbacks.get(`${providerId}/${modelId}`);
  if (!fallback) return metadata;
  return {
    ...fallback,
    ...metadata,
    capabilities: { ...fallback.capabilities, ...metadata?.capabilities },
  };
}

export function subscriptionWindowFields(metadata) {
  const fields = {};
  if (metadata?.capabilities?.contextWindow) fields.context_length = metadata.capabilities.contextWindow;
  if (metadata?.contextWindows) fields.context_windows = metadata.contextWindows;
  if (metadata?.maxContextWindow) fields.max_context_length = metadata.maxContextWindow;
  return fields;
}

// Use the default the subscription endpoint actually returns. Extended
// windows are choices and do not replace the default.
export function getSubscriptionModelMetadata(model) {
  const capabilities = {};
  const contextWindow = model.context_window ?? model.context_length ?? model.contextLength;
  const maxOutput = model.max_output_tokens ?? model.maxOutputTokens;
  if (positiveInteger(contextWindow)) capabilities.contextWindow = contextWindow;
  if (positiveInteger(maxOutput)) capabilities.maxOutput = maxOutput;
  if (typeof model.isVL === "boolean") {
    capabilities.vision = model.isVL;
  } else if (Array.isArray(model.input_modalities)) {
    capabilities.vision = model.input_modalities.includes("image");
  }
  if (typeof model.isReasoning === "boolean") capabilities.reasoning = model.isReasoning;
  const contextWindows = Array.isArray(model.context_windows)
    ? [...new Set(model.context_windows.filter(positiveInteger))]
    : [];
  const maxContextWindow = positiveInteger(model.max_context_window) ? model.max_context_window : null;
  if (!Object.keys(capabilities).length && !contextWindows.length && !maxContextWindow) return null;
  return {
    capabilities,
    ...(contextWindows.length ? { contextWindows } : {}),
    ...(maxContextWindow ? { maxContextWindow } : {}),
  };
}
