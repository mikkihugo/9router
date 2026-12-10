/**
 * Stream-to-JSON Converter
 * Converts Responses API SSE stream to single JSON response
 * Used when client requests non-streaming but provider forces streaming (e.g., Codex)
 */

import { readResponsesJsonChunk } from "../utils/responsesJsonIdleTimeout.js";

import { RESPONSES_STATUS } from "../translator/schema/finishReasons.js";
import { createSseLineEndingNormalizer } from "../utils/streamHelpers.js";
import { RESPONSES_ERROR_TERMINAL_WAIT_MS } from "../utils/responsesStreamHelpers.js";
import { RESPONSES_EVENT } from "../translator/schema/streamEvents.js";

// Terminal usage, keeping the cached/reasoning breakdowns the totals come with.
function readUsage(state, usage) {
  state.usage.input_tokens = usage.input_tokens || 0;
  state.usage.output_tokens = usage.output_tokens || 0;
  state.usage.total_tokens = usage.total_tokens || 0;
  if (usage.input_tokens_details) state.usage.input_tokens_details = usage.input_tokens_details;
  if (usage.output_tokens_details) state.usage.output_tokens_details = usage.output_tokens_details;
}

const itemId = (item) => item?.id || item?.call_id;
// Ids decide when both have one; some backends send none, then the slot's type does.
const isSameItem = (held, item) => !!held
  && (itemId(held) && itemId(item) ? itemId(held) === itemId(item) : held.type === item?.type);
// How much of the turn a copy of an item holds.
const payloadSize = (item) =>
  JSON.stringify([item?.content ?? "", item?.summary ?? "", item?.arguments ?? "", item?.input ?? ""]).length;

// A cut-off turn may carry a partial item only on the terminal event, or a
// fuller copy of one that already arrived as output_item.done.
function mergeTerminalOutput(items, output) {
  output.forEach((item, index) => {
    const id = itemId(item);
    const sameId = id ? [...items].find(([, held]) => itemId(held) === id) : undefined;
    const slot = sameId ? sameId[0] : isSameItem(items.get(index), item) ? index : undefined;
    if (slot === undefined) {
      items.set(items.has(index) ? Math.max(...items.keys()) + 1 : index, item);
      return;
    }
    const held = items.get(slot);
    if (payloadSize(item) > payloadSize(held)) items.set(slot, { ...held, ...item });
  });
}

function readTerminalResponse(state, response, status) {
  state.status = status;
  state.hasTerminalEvent = true;
  if (response.model) state.model = response.model;
  if (response.usage) readUsage(state, response.usage);
  if (response.incomplete_details) state.incompleteDetails = response.incomplete_details;
  if (response.error) state.error = response.error;
  if (Array.isArray(response.output)) mergeTerminalOutput(state.items, response.output);
}

/**
 * Process a single SSE message and update state accordingly.
 */
function processSSEMessage(msg, state) {
  if (!msg.trim()) return;

  const eventMatch = msg.match(/^event:\s*(.+)$/m);
  const dataMatch = msg.match(/^data:\s*(.+)$/m);
  if (!dataMatch) return;

  const dataStr = dataMatch[1].trim();
  if (dataStr === "[DONE]") return;

  let parsed;
  try { parsed = JSON.parse(dataStr); }
  catch { return; }

  // The `event:` line is optional: the payload names its own type.
  const eventType = eventMatch?.[1].trim() || parsed.type || (parsed.error ? "error" : null);

  if (eventType === "response.created") {
    state.responseId = parsed.response?.id || state.responseId;
    state.created = parsed.response?.created_at || state.created;
  } else if (eventType === "response.output_item.done") {
    state.items.set(parsed.output_index ?? 0, parsed.item);
  } else if (eventType === RESPONSES_EVENT.COMPLETED || eventType === "response.done") {
    const status = parsed.response?.status === RESPONSES_STATUS.INCOMPLETE
      ? RESPONSES_STATUS.INCOMPLETE
      : RESPONSES_STATUS.COMPLETED;
    readTerminalResponse(state, parsed.response || {}, status);
  } else if (eventType === RESPONSES_EVENT.INCOMPLETE) {
    readTerminalResponse(state, parsed.response || {}, RESPONSES_STATUS.INCOMPLETE);
  } else if (eventType === RESPONSES_EVENT.FAILED) {
    readTerminalResponse(state, parsed.response || {}, RESPONSES_STATUS.FAILED);
  } else if (eventType === "error") {
    state.status = RESPONSES_STATUS.FAILED;
    state.error = parsed.error || { message: parsed.message };
  }
}

const EMPTY_RESPONSE = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };

/**
 * Convert Responses API SSE stream to single JSON response
 * @param {ReadableStream} stream - SSE stream from provider
 * @returns {Promise<Object>} Final JSON response in Responses API format
 */
export async function convertResponsesStreamToJson(stream) {
  if (!stream || typeof stream.getReader !== "function") {
    return { id: `resp_${Date.now()}`, object: "response", created_at: Math.floor(Date.now() / 1000), status: "failed", output: [], usage: { ...EMPTY_RESPONSE } };
  }

  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const toLineFeeds = createSseLineEndingNormalizer();
  let buffer = "";

  const state = {
    responseId: "",
    created: Math.floor(Date.now() / 1000),
    status: RESPONSES_STATUS.IN_PROGRESS,
    usage: { ...EMPTY_RESPONSE },
    items: new Map()
  };

  let errorWait = null;
  // Not awaited: cancelling must never be what holds the reply back.
  const stopReading = () => reader.cancel().catch(() => {});

  try {
    while (true) {
      const { done, value } = await readResponsesJsonChunk(reader);
      if (done) break;

      buffer += toLineFeeds(decoder.decode(value, { stream: true }));
      const messages = buffer.split("\n\n");
      buffer = messages.pop() || "";

      for (const msg of messages) {
        processSSEMessage(msg, state);
      }

      // Nothing follows a terminal event, so do not wait for the connection.
      if (state.hasTerminalEvent) {
        stopReading();
        break;
      }
      // A bare error: give response.failed a bounded time to arrive.
      if (state.error && !errorWait) errorWait = setTimeout(stopReading, RESPONSES_ERROR_TERMINAL_WAIT_MS);
    }

    // Flush remaining buffer (last event may not end with \n\n)
    if (buffer.trim()) {
      processSSEMessage(buffer, state);
    }
  } finally {
    clearTimeout(errorWait);
    reader.releaseLock();
  }

  // Build output array from accumulated items (ordered by index)
  const output = [];
  const maxIndex = state.items.size > 0 ? Math.max(...state.items.keys()) : -1;
  for (let i = 0; i <= maxIndex; i++) {
    output.push(state.items.get(i) || { type: "message", content: [], role: "assistant" });
  }

  return {
    id: state.responseId || `resp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    object: "response",
    created_at: state.created,
    status: state.status || "completed",
    output,
    usage: state.usage,
    ...(state.model ? { model: state.model } : {}),
    ...(state.incompleteDetails ? { incomplete_details: state.incompleteDetails } : {}),
    ...(state.error ? { error: state.error } : {})
  };
}
