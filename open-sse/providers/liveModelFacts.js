// A provider may expose just an ID. Do not turn missing data into false
// or copy arbitrary upstream properties into a shared model response.
export function liveModelFacts(row) {
  const caps = row?.capabilities;
  const supports = caps?.supports;
  const limits = caps?.limits;
  const result = {};
  const boolean = (key, value) => {
    if (typeof value === "boolean") result[key] = value;
  };
  const limit = (key, value) => {
    if (Number.isSafeInteger(value) && value > 0) result[key] = value;
  };
  boolean("tools", supports?.tool_calls ?? caps?.tools ?? row.supportsTools ?? row.tool_call);
  boolean("vision", supports?.vision ?? caps?.vision ?? row.isVL ?? row.supportsImages);
  boolean("reasoning", caps?.reasoning ?? row.isReasoning ?? row.supportsReasoning ?? row.supportsThinking ?? row.reasoning);
  boolean("structuredOutput", supports?.structured_outputs ?? caps?.structuredOutput ?? row.structured_output);
  boolean("thinkingCanDisable", caps?.thinkingCanDisable ?? row.supportsDisablingThinking);
  limit("contextWindow", limits?.max_context_window_tokens ?? caps?.contextWindow ??
    row.contextLength ?? row.context_length ?? row.context_window ?? row.limit?.context ?? limits?.max_prompt_tokens);
  limit("maxInputTokens", limits?.max_prompt_tokens ?? row.maxInputTokens);
  limit("maxOutput", limits?.max_output_tokens ?? caps?.maxOutput ?? row.maxOutputTokens ??
    row.max_output_tokens ?? row.max_completion_tokens ?? row.top_provider?.max_completion_tokens ?? row.limit?.output);

  for (const key of ["pdf", "audioInput", "videoInput", "search", "imageOutput", "audioOutput"]) {
    boolean(key, caps?.[key]);
  }
  const options = Array.isArray(row.reasoning_options) ? row.reasoning_options : null;
  const effort = supports?.reasoning_effort ?? caps?.thinkingLevels ?? row.supportedEffortLevels ??
    row.supported_reasoning_levels ?? row.reasoning_efforts ?? row.thinking_levels ??
    options?.find(o => o?.type === "effort")?.values ?? (options?.length === 0 ? [] : undefined);
  if (Array.isArray(effort)) {
    const values = effort.map(item => typeof item === "string" ? item : item?.value ?? item?.effort)
      .filter(level => typeof level === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(level));
    if (values.length || !effort.length) {
      result.thinkingLevels = [...new Set(values)];
      if (values.length) result.reasoning ??= true;
    }
  }
  if (supports?.adaptive_thinking === true) result.reasoning ??= true;
  if (options?.some(o => o?.type === "toggle")) result.thinkingCanDisable ??= true;
  const budget = options?.find(o => o?.type === "budget_tokens");
  const min = supports?.min_thinking_budget ?? budget?.min;
  const max = supports?.max_thinking_budget ?? budget?.max;
  if (Number.isSafeInteger(min) && Number.isSafeInteger(max) && min >= 0 && max >= min) {
    result.thinkingRange = { min, max };
    result.reasoning ??= true;
  }
  return result;
}
