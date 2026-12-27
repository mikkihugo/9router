// Normalize only public capability fields. Never persist an upstream model object,
// credentials, URLs, pricing, or a guessed provider/route in this overlay.
const levels = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

export function effortLevels(values) {
  if (!Array.isArray(values)) return undefined;
  const valid = values.map(v => typeof v === "string" ? v : v?.value ?? v?.effort)
    .filter(v => levels.has(v));
  return values.length && !valid.length ? undefined : [...new Set(valid)];
}

export function modelFacts(row) {
  const facts = {};
  if (!row || typeof row !== "object") return facts;
  const identity = row.canonical_model_id;
  if (typeof identity === "string" && /^[\w.-]+\/[\w.+:-]+$/.test(identity)) {
    facts.canonicalModelId = identity;
  }
  for (const [source, target] of [
    ["reasoning", "reasoning"], ["tool_call", "tools"], ["structured_output", "structuredOutput"],
  ]) {
    if (typeof row[source] === "boolean") facts[target] = row[source];
  }
  const options = row.reasoning_options;
  if (Array.isArray(options)) {
    const effort = options.find(o => o?.type === "effort");
    const budget = options.find(o => o?.type === "budget_tokens");
    const toggle = options.some(o => o?.type === "toggle");
    const values = effortLevels(effort?.values);
    if (values || !options.length || toggle || budget) {
      facts.thinkingLevels = values || [];
      facts.thinkingBudget = !!budget;
      facts.thinkingCanDisable = toggle || !!values?.includes("none");
    }
    if (budget && Number.isSafeInteger(budget.min) && budget.min >= 0 &&
        Number.isSafeInteger(budget.max) && budget.max >= budget.min) {
      facts.thinkingRange = { min: budget.min, max: budget.max };
    }
  }
  return facts;
}

// A disabled capability wins over stale detail from a lower layer.
export function mergeFacts(base, facts) {
  const result = { ...base, ...facts };
  if (result.reasoning === false) {
    delete result.thinkingLevels;
    delete result.thinkingBudget;
    delete result.thinkingRange;
    delete result.thinkingCanDisable;
  } else if (result.thinkingCanDisable === false && result.thinkingLevels?.includes("none")) {
    result.thinkingLevels = result.thinkingLevels.filter(level => level !== "none");
  }
  return result;
}
