function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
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
