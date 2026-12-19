/**
 * Ollama in this repo: THREE different things. Do not mix them.
 *
 * 1. OLLAMA CLOUD (upstream provider; the gateway is the client). Models and context
 *    length come from ollama.com: GET /api/tags for the list, POST /api/show for
 *    model_info["<architecture>.context_length"], cached 5 minutes.
 *    Files: open-sse/providers/registry/ollama.js, open-sse/services/ollamaCloudModels.js.
 *
 * 2. OLLAMA SERVER (the gateway is the server). 9router answers the Ollama HTTP API at
 *    the host root, so Ollama clients (ollama CLI, ollama-python, Open WebUI, ...) can
 *    use any gateway model, combo or custom model, with the /v1 access rule.
 *    Routes: src/app/api/{tags,show,chat,generate,embed,embeddings,ps,create,copy,
 *    delete,pull,push,blobs}/route.js. Handlers: src/sse/handlers/ollamaServer.js.
 *    Wire format: this file (Ollama <-> OpenAI chat), open-sse/services/ollamaModelInfo.js
 *    (tags details, show fields), open-sse/utils/ollamaTransform.js (SSE -> JSON lines).
 *    Behaviour: /api/chat and /api/generate stream NDJSON unless stream:false; an empty
 *    prompt or messages answers done_reason load (unload for keep_alive 0); /api/ps is
 *    always empty (no model is held); management routes answer 501 (no model store);
 *    errors come back as {"error": "..."} with the upstream status.
 *
 * 3. OLLAMA LOCAL (provider ollama-local; the gateway is the client). 9router sends
 *    requests to an Ollama process on the host (127.0.0.1:11434), keyless.
 *    Files: open-sse/providers/registry/ollama-local.js, open-sse/executors/ollama-local.js,
 *    open-sse/handlers/{embedding,tts}Providers/ollamaLocal.js. Unrelated to role 2.
 *
 * This file is role 2, the conversion layer. Pure functions only: no I/O, so every
 * mapping is unit-testable. Consumer: src/sse/handlers/ollamaServer.js.
 */

/** Ollama options that have an OpenAI equivalent; a num_predict of -1 or 0 means "no limit". */
const OLLAMA_OPTION_TO_OPENAI = {
  temperature: "temperature",
  top_p: "top_p",
  seed: "seed",
  frequency_penalty: "frequency_penalty",
  presence_penalty: "presence_penalty",
  stop: "stop",
  num_predict: "max_tokens",
};
const DEFAULT_IMAGE_MIME_TYPE = "image/png";
const REASONING_EFFORTS = new Set(["low", "medium", "high"]);
const NDJSON_CONTENT_TYPE = "application/x-ndjson";

/** CORS headers every Ollama server route returns, including errors. */
export const OLLAMA_CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

/**
 * Map Ollama's Modelfile options to OpenAI request fields. num_predict -1 or 0 means
 * "no limit" and is dropped.
 * @param {object|undefined} options Ollama options object
 * @returns {object} OpenAI fields (temperature, top_p, seed, penalties, stop, max_tokens)
 */
export function mapOllamaOptions(options) {
  const mapped = {};
  for (const [ollamaName, openAiName] of Object.entries(OLLAMA_OPTION_TO_OPENAI)) {
    const value = options?.[ollamaName];
    if (value === undefined || value === null) continue;
    if (ollamaName === "num_predict" && !(value > 0)) continue;
    mapped[openAiName] = value;
  }
  return mapped;
}

/**
 * A message body as a string, or as OpenAI content parts when images are present.
 * @param {string} text Ollama message content
 * @param {string[]|undefined} images base64 PNG images
 * @returns {string|object[]} OpenAI content
 */
function contentWithImages(text, images) {
  if (!Array.isArray(images) || images.length === 0) return text;
  return [
    { type: "text", text },
    ...images.map((base64) => ({
      type: "image_url",
      image_url: { url: `data:${DEFAULT_IMAGE_MIME_TYPE};base64,${base64}` },
    })),
  ];
}

/**
 * One Ollama tool call to an OpenAI tool call, arguments serialised to a JSON string.
 * @param {object} call Ollama tool call ({function:{name,arguments}})
 * @param {number} index position, used when the call has no id
 * @returns {object} OpenAI tool call
 */
function toOpenAiToolCall(call, index) {
  const args = call?.function?.arguments;
  return {
    id: call?.id || `call_${index}`,
    type: "function",
    function: {
      name: call?.function?.name,
      arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}),
    },
  };
}

/**
 * An Ollama chat message to an OpenAI message; a tool message carries tool_call_id.
 * @param {object} message Ollama message ({role, content, images?, tool_calls?, tool_name?})
 * @returns {object} OpenAI message
 */
function toOpenAiMessage(message) {
  const text = typeof message?.content === "string" ? message.content : "";
  if (message?.role === "tool") {
    return { role: "tool", content: text, tool_call_id: message.tool_call_id || message.tool_name || "tool" };
  }
  const converted = { role: message?.role, content: contentWithImages(text, message?.images) };
  if (Array.isArray(message?.tool_calls) && message.tool_calls.length > 0) {
    converted.tool_calls = message.tool_calls.map(toOpenAiToolCall);
  }
  return converted;
}

/**
 * Ollama format to OpenAI response_format: "json" becomes json_object, a schema
 * becomes json_schema.
 * @param {string|object|undefined} format Ollama format field
 * @returns {object|undefined} response_format
 */
function responseFormatOf(format) {
  if (format === "json") return { type: "json_object" };
  if (format && typeof format === "object") {
    return { type: "json_schema", json_schema: { name: "response", schema: format } };
  }
  return undefined;
}

/**
 * Ollama think (true, false or low/medium/high/max) to reasoning_effort: max becomes
 * high, booleans are dropped.
 * @param {boolean|string|undefined} think Ollama think field
 * @returns {string|undefined} reasoning_effort
 */
function reasoningEffortOf(think) {
  if (typeof think !== "string") return undefined;
  if (think === "max") return "high";
  return REASONING_EFFORTS.has(think) ? think : undefined;
}

/**
 * Fields chat and generate share: model, stream (Ollama defaults to true), options,
 * response_format, reasoning_effort.
 * @param {object} body Ollama request
 * @returns {object} OpenAI request fields
 */
function sharedRequestFields(body) {
  const fields = { model: body.model, stream: body.stream !== false, ...mapOllamaOptions(body.options) };
  const responseFormat = responseFormatOf(body.format);
  if (responseFormat) fields.response_format = responseFormat;
  const effort = reasoningEffortOf(body.think);
  if (effort) fields.reasoning_effort = effort;
  return fields;
}

/**
 * An Ollama /api/chat request to an OpenAI chat request. Ollama streams by default,
 * OpenAI does not: stream stays on unless the client says false.
 * @param {object} body Ollama request ({model, messages, tools?, format?, options?, think?})
 * @returns {object} OpenAI request
 */
export function ollamaChatToOpenAi(body) {
  const request = {
    ...sharedRequestFields(body),
    messages: (Array.isArray(body.messages) ? body.messages : []).map(toOpenAiMessage),
  };
  if (Array.isArray(body.tools) && body.tools.length > 0) request.tools = body.tools;
  return request;
}

/**
 * An Ollama /api/generate request to an OpenAI chat request: system becomes a system
 * message, prompt the user message.
 * @param {object} body Ollama request ({model, prompt, system?, images?, options?, format?, think?})
 * @returns {object} OpenAI request
 */
export function ollamaGenerateToOpenAi(body) {
  const messages = [];
  if (typeof body.system === "string" && body.system) messages.push({ role: "system", content: body.system });
  messages.push({ role: "user", content: contentWithImages(String(body.prompt ?? ""), body.images) });
  return { ...sharedRequestFields(body), messages };
}

/**
 * An OpenAI finish_reason to an Ollama done_reason; everything but "length" is "stop".
 * @param {string|undefined} finishReason OpenAI finish reason
 * @returns {"length"|"stop"} Ollama done reason
 */
function doneReasonOf(finishReason) {
  return finishReason === "length" ? "length" : "stop";
}

/**
 * Parse an OpenAI tool call's JSON argument string; anything unparseable becomes an
 * empty object.
 * @param {string|object} raw arguments as Ollama wants them (object) or as OpenAI sends them (string)
 * @returns {object} parsed arguments
 */
function parseToolArguments(raw) {
  if (typeof raw !== "string") return raw ?? {};
  try {
    return JSON.parse(raw || "{}");
  } catch {
    return {};
  }
}

/**
 * OpenAI token usage to Ollama evaluation counts (prompt_eval_count, eval_count).
 * @param {object|undefined} usage OpenAI usage
 * @returns {object} Ollama counts, empty when unknown
 */
function usageFieldsOf(usage) {
  const fields = {};
  if (Number.isFinite(usage?.prompt_tokens)) fields.prompt_eval_count = usage.prompt_tokens;
  if (Number.isFinite(usage?.completion_tokens)) fields.eval_count = usage.completion_tokens;
  return fields;
}

/**
 * A non-streaming OpenAI chat completion to an Ollama /api/chat response: message,
 * done, done_reason, thinking, tool_calls (arguments back as an object) and the
 * evaluation counts.
 * @param {object} completion OpenAI chat completion
 * @param {string} model the Ollama model name to echo
 * @returns {object} Ollama chat response
 */
export function openAiToOllamaChat(completion, model) {
  const choice = completion?.choices?.[0] || {};
  const source = choice.message || {};
  const message = { role: source.role || "assistant", content: source.content ?? "" };
  if (source.reasoning_content) message.thinking = source.reasoning_content;
  if (Array.isArray(source.tool_calls) && source.tool_calls.length > 0) {
    message.tool_calls = source.tool_calls.map((call) => ({
      function: { name: call.function?.name, arguments: parseToolArguments(call.function?.arguments) },
    }));
  }
  return {
    model,
    created_at: new Date().toISOString(),
    message,
    done: true,
    done_reason: doneReasonOf(choice.finish_reason),
    ...usageFieldsOf(completion?.usage),
  };
}

/**
 * A non-streaming OpenAI chat completion to an Ollama /api/generate response: the
 * text is in response.
 * @param {object} completion OpenAI chat completion
 * @param {string} model the Ollama model name to echo
 * @returns {object} Ollama generate response
 */
export function openAiToOllamaGenerate(completion, model) {
  const chat = openAiToOllamaChat(completion, model);
  const { message, ...rest } = chat;
  return { ...rest, response: message.content, ...(message.thinking ? { thinking: message.thinking } : {}) };
}

/**
 * An Ollama /api/embed or /api/embeddings request to an OpenAI embeddings request.
 * Ollama accepts a string, a list, or objects with text; media is not forwarded.
 * @param {object} body Ollama request ({model, input|prompt, dimensions?})
 * @returns {object} OpenAI embeddings request
 */
export function ollamaEmbedToOpenAi(body) {
  const raw = body.input ?? body.prompt;
  const asText = (item) => (typeof item === "string" ? item : String(item?.text ?? ""));
  const input = Array.isArray(raw) ? raw.map(asText) : asText(raw);
  const request = { model: body.model, input };
  if (Number.isInteger(body.dimensions)) request.dimensions = body.dimensions;
  return request;
}

/**
 * OpenAI embedding rows ordered by index, as plain vectors.
 * @param {object} embeddingsResponse OpenAI embeddings response ({data:[{index,embedding}]})
 * @returns {number[][]} vectors in input order
 */
function sortedEmbeddings(embeddingsResponse) {
  const rows = Array.isArray(embeddingsResponse?.data) ? [...embeddingsResponse.data] : [];
  return rows.sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((row) => row.embedding);
}

/**
 * An OpenAI embeddings response to Ollama /api/embed: a list of vectors.
 * @param {object} embeddingsResponse OpenAI embeddings response
 * @param {string} model the Ollama model name to echo
 * @returns {object} Ollama embed response ({model, embeddings, prompt_eval_count?})
 */
export function openAiToOllamaEmbed(embeddingsResponse, model) {
  return {
    model,
    embeddings: sortedEmbeddings(embeddingsResponse),
    ...(Number.isFinite(embeddingsResponse?.usage?.prompt_tokens)
      ? { prompt_eval_count: embeddingsResponse.usage.prompt_tokens }
      : {}),
  };
}

/**
 * An OpenAI embeddings response to the legacy Ollama /api/embeddings: a single vector.
 * @param {object} embeddingsResponse OpenAI embeddings response
 * @returns {{embedding:number[]}} Ollama embedding response
 */
export function openAiToOllamaEmbedding(embeddingsResponse) {
  return { embedding: sortedEmbeddings(embeddingsResponse)[0] ?? [] };
}

/**
 * One Ollama chat line to the final wire line: chat keeps message, generate renames
 * content to response, both gain created_at.
 * @param {object} parsed Ollama chat line from transformToOllama
 * @param {"chat"|"generate"} kind target endpoint
 * @returns {object} wire line
 */
function toStreamLine(parsed, kind) {
  const createdAt = parsed.created_at || new Date().toISOString();
  if (kind === "chat") return { ...parsed, created_at: createdAt };
  const line = { model: parsed.model, created_at: createdAt, response: parsed.message?.content ?? "", done: parsed.done };
  if (parsed.done_reason) line.done_reason = parsed.done_reason;
  return line;
}

/**
 * Re-shape the NDJSON stream that transformToOllama produces (chat lines) into the
 * final wire format: add created_at, and for /api/generate rename message.content to
 * response. A line that is not JSON is dropped.
 * @param {Response} response NDJSON response from transformToOllama
 * @param {"chat"|"generate"} kind target endpoint
 * @returns {Response} NDJSON response in the endpoint's final shape
 */
export function shapeOllamaStream(response, kind) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";

  const emit = (controller, line) => {
    if (!line.trim()) return;
    try {
      controller.enqueue(encoder.encode(JSON.stringify(toStreamLine(JSON.parse(line), kind)) + "\n"));
    } catch {
      // A line that is not JSON cannot be shaped; drop it rather than break the stream.
    }
  };

  const shaper = new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) emit(controller, line);
    },
    flush(controller) {
      emit(controller, buffer + decoder.decode());
    },
  });

  return new Response(response.body.pipeThrough(shaper), {
    status: response.status,
    headers: { "Content-Type": NDJSON_CONTENT_TYPE, ...OLLAMA_CORS_HEADERS },
  });
}
