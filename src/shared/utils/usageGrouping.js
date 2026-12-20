export const USAGE_VALUE_COLUMNS = {
  tokens: [
    { field: "promptTokens", label: "Input" },
    { field: "cachedTokens", label: "Cached" },
    { field: "completionTokens", label: "Output" },
    { field: "totalTokens", label: "Total" },
  ],
  costs: [
    { field: "inputCost", label: "Input" },
    { field: "cachedCost", label: "Cached" },
    { field: "outputCost", label: "Output" },
    { field: "cost", label: "Total" },
  ],
};

export function sortData(dataMap, pendingMap = {}, sortBy, sortOrder) {
  return Object.entries(dataMap || {})
    .map(([key, data]) => {
      const totalTokens = (data.promptTokens || 0) + (data.completionTokens || 0);
      const totalCost = data.cost || 0;
      // ponytail: cost split is a token-share allocation of the (rate-accurate)
      // server total, not a per-rate recompute. cached is a subset of prompt, so
      // peel it out of the input share. Upgrade to a stored per-component cost
      // breakdown if exact cached-rate cost display is needed.
      const cachedTokens = data.cachedTokens || 0;
      const nonCachedInput = Math.max(0, (data.promptTokens || 0) - cachedTokens);
      const inputCost = totalTokens > 0 ? nonCachedInput * (totalCost / totalTokens) : 0;
      const cachedCost = totalTokens > 0 ? cachedTokens * (totalCost / totalTokens) : 0;
      const outputCost = totalTokens > 0 ? (data.completionTokens || 0) * (totalCost / totalTokens) : 0;
      return { ...data, key, totalTokens, totalCost, inputCost, cachedCost, outputCost, pending: pendingMap[key] || 0 };
    })
    .sort((a, b) => {
      let valA = a[sortBy];
      let valB = b[sortBy];
      if (typeof valA === "string") valA = valA.toLowerCase();
      if (typeof valB === "string") valB = valB.toLowerCase();
      if (valA < valB) return sortOrder === "asc" ? -1 : 1;
      if (valA > valB) return sortOrder === "asc" ? 1 : -1;
      return 0;
    });
}

export function getGroupKey(item, keyField) {
  switch (keyField) {
    case "rawModel": return item.rawModel || "Unknown Model";
    case "accountName": return item.accountName || `Account ${item.connectionId?.slice(0, 8)}...` || "Unknown Account";
    case "keyName": return item.apiKeyMasked ? `${item.keyName} (${item.apiKeyMasked})` : item.keyName || "Unknown Key";
    case "endpoint": return item.endpoint || "Unknown Endpoint";
    default: return item[keyField] || "Unknown";
  }
}

// Display-only digest suffix for API-key groups whose name and mask collide
// (same first 8 and last 4 characters). Group identity always uses the full
// apiKeyId (the bucket digest usageRepo already exposes, never the key), so
// two ids sharing this prefix still keep separate totals.
const API_KEY_ID_LABEL_LENGTH = 6;
const GROUP_ID_SEPARATOR = "\u0000";

// Labels shared by more than one distinct apiKeyId; those groups are keyed by
// label + full apiKeyId instead of being summed into one row.
function findCollidingKeyLabels(data) {
  const idsByLabel = new Map();
  for (const item of data) {
    if (!item.apiKeyId) continue;
    const label = getGroupKey(item, "keyName");
    if (!idsByLabel.has(label)) idsByLabel.set(label, new Set());
    idsByLabel.get(label).add(item.apiKeyId);
  }
  return new Map([...idsByLabel].filter(([, ids]) => ids.size > 1));
}

// Shortest id prefix (at least API_KEY_ID_LABEL_LENGTH) that is unique among
// the ids sharing one label, so colliding rows also read differently.
function distinctIdPrefixLength(ids) {
  const list = [...ids];
  const longest = Math.max(...list.map((id) => id.length));
  for (let length = API_KEY_ID_LABEL_LENGTH; length < longest; length += 1) {
    if (new Set(list.map((id) => id.slice(0, length))).size === list.length) return length;
  }
  return longest;
}

export function groupDataByKey(data, keyField) {
  if (!Array.isArray(data)) return [];
  const groups = {};
  const collidingKeyLabels = keyField === "keyName" ? findCollidingKeyLabels(data) : new Map();
  const suffixLengthByLabel = new Map([...collidingKeyLabels].map(([label, ids]) => [label, distinctIdPrefixLength(ids)]));
  data.forEach((item) => {
    const label = getGroupKey(item, keyField);
    const splitByKeyId = collidingKeyLabels.has(label) && Boolean(item.apiKeyId);
    // groupId: identity (map key, React key, expand state); groupKey: display label.
    const gk = splitByKeyId ? `${label}${GROUP_ID_SEPARATOR}${item.apiKeyId}` : label;
    if (!groups[gk]) {
      groups[gk] = {
        groupId: gk,
        groupKey: splitByKeyId ? `${label} #${item.apiKeyId.slice(0, suffixLengthByLabel.get(label))}` : label,
        summary: { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0, cost: 0, inputCost: 0, cachedCost: 0, outputCost: 0, lastUsed: null, pending: 0 },
        items: [],
      };
    }
    const s = groups[gk].summary;
    s.requests += item.requests || 0;
    s.promptTokens += item.promptTokens || 0;
    s.completionTokens += item.completionTokens || 0;
    s.cachedTokens += item.cachedTokens || 0;
    s.totalTokens += item.totalTokens || 0;
    s.cost += item.cost || 0;
    s.inputCost += item.inputCost || 0;
    s.cachedCost += item.cachedCost || 0;
    s.outputCost += item.outputCost || 0;
    s.pending += item.pending || 0;
    if (item.lastUsed && (!s.lastUsed || new Date(item.lastUsed) > new Date(s.lastUsed))) {
      s.lastUsed = item.lastUsed;
    }
    groups[gk].items.push(item);
  });
  return Object.values(groups);
}

function compareValues(valA, valB, sortOrder) {
  const missA = valA === null || valA === undefined;
  const missB = valB === null || valB === undefined;
  if (missA || missB) {
    if (missA && missB) return 0;
    return (missA ? -1 : 1) * (sortOrder === "asc" ? 1 : -1);
  }
  if (typeof valA === "string") valA = valA.toLowerCase();
  if (typeof valB === "string") valB = valB.toLowerCase();
  if (valA < valB) return sortOrder === "asc" ? -1 : 1;
  if (valA > valB) return sortOrder === "asc" ? 1 : -1;
  return 0;
}

export function buildUsageGroups(dataMap, pendingMap, sortBy, sortOrder, keyField) {
  const groups = groupDataByKey(sortData(dataMap, pendingMap, sortBy, sortOrder), keyField);
  if (sortBy === keyField) {
    return groups.sort((a, b) => compareValues(a.groupKey, b.groupKey, sortOrder));
  }
  if (groups.length && Object.hasOwn(groups[0].summary, sortBy)) {
    return groups.sort((a, b) => compareValues(a.summary[sortBy], b.summary[sortBy], sortOrder));
  }
  return groups;
}
