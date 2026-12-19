/**
 * OLLAMA SERVER side: request handlers behind the root /api/chat, /api/generate,
 * /api/embed, /api/embeddings and the unsupported management routes.
 *
 * Role: 9router answers as an Ollama server for Ollama clients. A request in Ollama
 * format is converted (open-sse/services/ollamaServer.js), sent through the normal
 * gateway handlers (handleChat, handleEmbeddings: same keys, combos and fallback as
 * /v1), and the answer is converted back. This is not the Ollama Cloud provider and
 * not the ollama-local provider. The role map for all three is at the top of
 * open-sse/services/ollamaServer.js.
 *
 * Failure boundary: a bad request answers 400 in Ollama's {"error": "..."} shape; an
 * upstream failure keeps its status and message; an exception inside the gateway
 * answers 500 in the same shape; routes that need a model store (create, copy,
 * delete, pull, push, blobs) answer 501.
 */

import { handleChat } from "@/sse/handlers/chat.js";
import { handleEmbeddings } from "@/sse/handlers/embeddings.js";
import { initTranslators } from "open-sse/translator/index.js";
import {
  OLLAMA_CORS_HEADERS,
  ollamaChatToOpenAi,
  ollamaEmbedToOpenAi,
  ollamaGenerateToOpenAi,
  openAiToOllamaChat,
  openAiToOllamaEmbed,
  openAiToOllamaEmbedding,
  openAiToOllamaGenerate,
  openAiStreamToOllama,
} from "open-sse/services/ollamaServer.js";

const KEEP_ALIVE_UNLOAD = 0;
const INTERNAL_ERROR_STATUS = 500;
let translatorsReady = false;

async function ensureTranslators() {
  if (translatorsReady) return;
  await initTranslators();
  translatorsReady = true;
}

export function ollamaError(message, status) {
  return Response.json({ error: message }, { status, headers: OLLAMA_CORS_HEADERS });
}

export function ollamaPreflight() {
  return new Response(null, { headers: OLLAMA_CORS_HEADERS });
}

/** Management routes need a model store this gateway does not have. */
export function ollamaUnsupported(operation) {
  return ollamaError(
    `${operation} is not supported: this gateway routes requests to hosted models and does not store models`,
    501,
  );
}

async function readJsonBody(request) {
  try {
    const body = await request.json();
    return body && typeof body === "object" ? body : null;
  } catch {
    return null;
  }
}

// Keep the caller's credentials and routing headers, replace the body.
function forwardAsJson(request, payload) {
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  headers.set("content-type", "application/json");
  return new Request(request.url, { method: "POST", headers, body: JSON.stringify(payload) });
}

// Gateway errors are OpenAI-shaped ({error:{message}}); Ollama clients read {error: "..."}.
async function toOllamaErrorResponse(response) {
  const text = await response.text().catch(() => "");
  let message = text.slice(0, 500) || `upstream returned ${response.status}`;
  try {
    const parsed = JSON.parse(text);
    message = parsed?.error?.message || (typeof parsed?.error === "string" ? parsed.error : message);
  } catch {
    // Not JSON: keep the raw text.
  }
  return ollamaError(message, response.status);
}

function loadOrUnloadReason(body) {
  return body.keep_alive === KEEP_ALIVE_UNLOAD ? "unload" : "load";
}

function jsonResponse(payload) {
  return Response.json(payload, { headers: OLLAMA_CORS_HEADERS });
}

/**
 * Run a handler and turn an exception into Ollama's {"error": "..."} 500, so an
 * Ollama client never gets the framework's HTML error page.
 * @param {string} route route name for the log line
 * @param {() => Promise<Response>} handler the request handler
 * @returns {Promise<Response>} the handler's response or the 500
 */
async function answerWithOllamaErrors(route, handler) {
  try {
    return await handler();
  } catch (error) {
    console.error("Ollama server request failed", { route, error });
    return ollamaError(error?.message || "internal error", INTERNAL_ERROR_STATUS);
  }
}

export function handleOllamaChat(request) {
  return answerWithOllamaErrors("/api/chat", () => answerOllamaChat(request));
}

async function answerOllamaChat(request) {
  const body = await readJsonBody(request);
  if (!body || typeof body.model !== "string" || !body.model) return ollamaError("model is required", 400);
  if (!Array.isArray(body.messages)) return ollamaError("messages is required", 400);
  // Ollama loads or unloads a model on an empty messages list; a gateway has nothing to load.
  if (body.messages.length === 0) {
    return jsonResponse({
      model: body.model,
      created_at: new Date().toISOString(),
      message: { role: "assistant", content: "" },
      done: true,
      done_reason: loadOrUnloadReason(body),
    });
  }

  await ensureTranslators();
  const payload = ollamaChatToOpenAi(body);
  const response = await handleChat(forwardAsJson(request, payload));
  if (!response.ok) return toOllamaErrorResponse(response);
  if (payload.stream) return openAiStreamToOllama(response, body.model, "chat");
  return jsonResponse(openAiToOllamaChat(await response.json(), body.model));
}

export function handleOllamaGenerate(request) {
  return answerWithOllamaErrors("/api/generate", () => answerOllamaGenerate(request));
}

async function answerOllamaGenerate(request) {
  const body = await readJsonBody(request);
  if (!body || typeof body.model !== "string" || !body.model) return ollamaError("model is required", 400);
  if (body.prompt === undefined || body.prompt === "") {
    return jsonResponse({
      model: body.model,
      created_at: new Date().toISOString(),
      response: "",
      done: true,
      done_reason: loadOrUnloadReason(body),
    });
  }

  await ensureTranslators();
  const payload = ollamaGenerateToOpenAi(body);
  const response = await handleChat(forwardAsJson(request, payload));
  if (!response.ok) return toOllamaErrorResponse(response);
  if (payload.stream) return openAiStreamToOllama(response, body.model, "generate");
  return jsonResponse(openAiToOllamaGenerate(await response.json(), body.model));
}

async function forwardEmbeddings(request, convertResponse) {
  const body = await readJsonBody(request);
  if (!body || typeof body.model !== "string" || !body.model) return ollamaError("model is required", 400);
  if ((body.input ?? body.prompt) === undefined) return ollamaError("input is required", 400);

  const response = await handleEmbeddings(forwardAsJson(request, ollamaEmbedToOpenAi(body)));
  if (!response.ok) return toOllamaErrorResponse(response);
  return jsonResponse(convertResponse(await response.json(), body.model));
}

export function handleOllamaEmbed(request) {
  return answerWithOllamaErrors("/api/embed", () => forwardEmbeddings(request, openAiToOllamaEmbed));
}

export function handleOllamaEmbedding(request) {
  return answerWithOllamaErrors("/api/embeddings", () => (
    forwardEmbeddings(request, (embeddingsResponse) => openAiToOllamaEmbedding(embeddingsResponse))
  ));
}
