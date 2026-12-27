// Discovery promises only what every possible fallback can serve. Execution
// still selects the wire format after routing to an individual provider.
const flags = ["tools", "reasoning", "vision", "pdf", "audioInput", "videoInput",
  "audioOutput", "imageOutput", "search", "structuredOutput", "thinkingCanDisable"];
const limits = ["contextWindow", "maxInputTokens", "maxOutput"];

function intersect(members) {
  const result = {};
  for (const key of flags) {
    if (members.some(m => typeof m[key] === "boolean")) result[key] = members.every(m => m[key] === true);
  }
  for (const key of limits) {
    if (members.every(m => Number.isFinite(m[key]) && m[key] > 0)) {
      result[key] = Math.min(...members.map(m => m[key]));
    }
  }
  result.thinkingLevels = result.reasoning ? (members[0].thinkingLevels || [])
    .filter(level => members.every(m => m.thinkingLevels?.includes(level))) : [];
  if (result.reasoning && members.every(m => m.thinkingRange)) {
    const min = Math.max(...members.map(m => m.thinkingRange.min));
    const max = Math.min(...members.map(m => m.thinkingRange.max));
    if (min <= max) result.thinkingRange = { min, max };
  }
  return result;
}

function advertise(row, caps) {
  const levels = caps.reasoning ? caps.thinkingLevels || [] : [];
  row.supports_reasoning = !!caps.reasoning;
  row.reasoning_efforts = levels.filter(level => ["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(level));
  if (levels.length) row.thinking_levels = levels;
  else delete row.thinking_levels;
}

// Work on response copies so an account-specific result never becomes
// part of a shared combo cache. No changes to visibility or routing.
export function describeChatModels(rows, combos, lookup, nonChat = new WeakSet()) {
  const profiles = new Map();
  const result = rows.map(row => {
    if (nonChat.has(row) || row.kind || row.owned_by === "combo" || !row.capabilities) return row;
    const profile = lookup(row.id, row);
    if (!profile) return row;
    profiles.set(row.id, profile);
    const copy = { ...row };
    advertise(copy, profile);
    return copy;
  });

  const visiting = new Set();
  function resolve(id) {
    if (profiles.has(id)) return profiles.get(id);
    if (!combos.has(id)) return lookup(id);
    if (visiting.has(id) || visiting.size >= 32) return null;
    const seats = combos.get(id)?.models;
    if (!Array.isArray(seats) || !seats.length) return null;
    visiting.add(id);
    const members = seats.map(seat => {
      if (typeof seat !== "string") return null;
      const clean = seat.replace(/\([^()]+\)\s*$/, "").trim();
      const caps = resolve(clean);
      return caps && clean !== seat
        ? { ...caps, thinkingLevels: [], thinkingRange: null, thinkingCanDisable: false }
        : caps;
    });
    visiting.delete(id);
    const profile = members.every(Boolean) ? intersect(members) : null;
    profiles.set(id, profile);
    return profile;
  }

  return result.map(row => {
    if (nonChat.has(row) || row.kind || row.owned_by !== "combo") return row;
    const caps = resolve(row.id);
    const copy = { ...row, capabilities: caps || {} };
    delete copy.context_length;
    delete copy.max_completion_tokens;
    if (caps?.contextWindow) copy.context_length = caps.contextWindow;
    if (caps?.maxOutput) copy.max_completion_tokens = caps.maxOutput;
    advertise(copy, copy.capabilities);
    return copy;
  });
}
