import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

const {
  MAX_UPSTREAM_RESPONSE_BYTES,
  UPSTREAM_BODY_TOO_LARGE,
  UPSTREAM_BODY_TOO_LARGE_MESSAGE,
  contentLengthExceedsLimit,
  readBodyWithLimit,
} = await import("../../open-sse/utils/upstreamBodyLimit.js");
const { handleNonStreamingResponse } = await import("../../open-sse/handlers/chatCore/nonStreamingHandler.js");
const { handleForcedSSEToJson } = await import("../../open-sse/handlers/chatCore/sseToJsonHandler.js");
const { handleStreamingResponse } = await import("../../open-sse/handlers/chatCore/streamingHandler.js");
const { convertResponsesStreamToJson } = await import("../../open-sse/transformer/streamToJsonConverter.js");
const { FORMATS } = await import("../../open-sse/translator/formats.js");

const encoder = new TextEncoder();

function trackedResponse(chunks, headers = {}, { keepOpen = false } = {}) {
  let cancelCalls = 0;
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      // A closed stream’s cancel() is a no-op; a live upstream body stays open.
      if (!keepOpen) controller.close();
    },
    cancel() {
      cancelCalls += 1;
    },
  });
  return { response: new Response(body, { headers }), cancelCalls: () => cancelCalls };
}

const oversizedHeaders = { "content-length": String(MAX_UPSTREAM_RESPONSE_BYTES + 1) };

function nonStreamingContext(response) {
  return {
    providerResponse: response,
    provider: "openai",
    model: "test-model",
    sourceFormat: FORMATS.OPENAI,
    targetFormat: FORMATS.OPENAI,
    body: { model: "test-model", stream: false, messages: [] },
    stream: false,
    requestStartTime: Date.now(),
    connectionId: "test-connection",
    clientRawRequest: { endpoint: "/v1/chat/completions" },
    onRequestSuccess: vi.fn(),
    trackDone: vi.fn(),
    appendLog: vi.fn(),
    reqLogger: { logProviderResponse: vi.fn(), logConvertedResponse: vi.fn() },
    log: { line: vi.fn() },
  };
}

function streamingContext(response) {
  return {
    providerResponse: response,
    provider: "openai",
    model: "test-model",
    sourceFormat: FORMATS.OPENAI,
    targetFormat: FORMATS.OPENAI,
    body: { model: "test-model", stream: true, messages: [] },
    stream: true,
    requestStartTime: Date.now(),
    connectionId: "test-connection",
    clientRawRequest: { endpoint: "/v1/chat/completions" },
    onRequestSuccess: vi.fn(),
    trackDone: vi.fn(),
    reqLogger: { logProviderResponse: vi.fn() },
    streamController: { handleError: vi.fn() },
    reqTag: "test-req",
    log: { errorLine: vi.fn() },
  };
}

function forcedSseContext(response) {
  return {
    providerResponse: response,
    provider: "codex",
    model: "test-model",
    sourceFormat: FORMATS.OPENAI,
    targetFormat: FORMATS.OPENAI_RESPONSES,
    body: { model: "test-model", stream: false, messages: [] },
    stream: false,
    requestStartTime: Date.now(),
    connectionId: "test-connection",
    clientRawRequest: { endpoint: "/v1/messages" },
    trackDone: vi.fn(),
    appendLog: vi.fn(),
  };
}

describe("readBodyWithLimit", () => {
  it("returns the text and byte count under the limit", async () => {
    const { response } = trackedResponse(["hello ", "world"]);
    await expect(readBodyWithLimit(response, 100)).resolves.toEqual({ ok: true, text: "hello world", bytes: 11 });
  });

  it("stops and cancels the body once the streamed bytes exceed the limit", async () => {
    const { response, cancelCalls } = trackedResponse(["x".repeat(64), "y".repeat(64)], {}, { keepOpen: true });
    const result = await readBodyWithLimit(response, 100);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe(UPSTREAM_BODY_TOO_LARGE);
    expect(result.text).toBe("");
    expect(result.bytes).toBe(128);
    expect(cancelCalls()).toBe(1);
  });

  it("rejects a declared content-length over the limit without reading the body", async () => {
    const { response, cancelCalls } = trackedResponse(["small"], oversizedHeaders, { keepOpen: true });
    const result = await readBodyWithLimit(response);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe(UPSTREAM_BODY_TOO_LARGE);
    expect(result.bytes).toBe(MAX_UPSTREAM_RESPONSE_BYTES + 1);
    expect(cancelCalls()).toBe(1);
  });

  it("detects an oversized declared content-length", () => {
    const { response } = trackedResponse(["small"], oversizedHeaders);
    expect(contentLengthExceedsLimit(response)).toBe(true);
    const ok = trackedResponse(["small"], { "content-length": "5" });
    expect(contentLengthExceedsLimit(ok.response)).toBe(false);
  });
});

describe("upstream body limit call sites", () => {
  it("non-streaming JSON: oversized body returns a 502 with a category-only message", async () => {
    const body = JSON.stringify({ choices: [{ message: { role: "assistant", content: "secret-answer" } }] });
    const { response } = trackedResponse([body], { "content-type": "application/json", ...oversizedHeaders });

    const result = await handleNonStreamingResponse(nonStreamingContext(response));

    expect(result.success).toBe(false);
    expect(result.status).toBe(502);
    const json = await result.response.json();
    expect(json.error.message).toBe(UPSTREAM_BODY_TOO_LARGE_MESSAGE);
    expect(JSON.stringify(json)).not.toContain("secret-answer");
  });

  it("non-streaming SSE: oversized body returns a 502", async () => {
    const { response } = trackedResponse(["data: {}\n\n"], { "content-type": "text/event-stream", ...oversizedHeaders });

    const result = await handleNonStreamingResponse(nonStreamingContext(response));

    expect(result.success).toBe(false);
    expect(result.status).toBe(502);
    expect((await result.response.json()).error.message).toBe(UPSTREAM_BODY_TOO_LARGE_MESSAGE);
  });

  it("non-streaming JSON: an under-limit body is parsed exactly as before", async () => {
    const body = JSON.stringify({ choices: [{ message: { role: "assistant", content: "hi" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
    const { response } = trackedResponse([body], { "content-type": "application/json" });

    const result = await handleNonStreamingResponse(nonStreamingContext(response));

    expect(result.success).toBe(true);
    const json = await result.response.json();
    expect(json.choices[0].message.content).toBe("hi");
  });

  it("forced SSE-to-JSON: an oversized declared body returns a 502 without reading it", async () => {
    const { response, cancelCalls } = trackedResponse(["data: {}\n\n"], { "content-type": "text/event-stream", ...oversizedHeaders });

    const result = await handleForcedSSEToJson(forcedSseContext(response));

    expect(result.success).toBe(false);
    expect(result.status).toBe(502);
    expect((await result.response.json()).error.message).toBe(UPSTREAM_BODY_TOO_LARGE_MESSAGE);
    expect(cancelCalls()).toBe(1);
  });

  it("SSE-to-JSON converter: overflow cancels the stream and returns a category-only failure", async () => {
    let cancelCalls = 0;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode("x".repeat(1024)));
        // Close shortly after so a reverted (unbounded) converter terminates
        // instead of hanging on the idle timeout.
        setTimeout(() => {
          try { controller.close(); } catch { /* already cancelled */ }
        }, 50);
      },
      cancel() {
        cancelCalls += 1;
      },
    });

    const result = await convertResponsesStreamToJson(stream, 10);

    expect(result.status).toBe("failed");
    expect(result.error.message).toBe(UPSTREAM_BODY_TOO_LARGE_MESSAGE);
    expect(result.error.code).toBe("upstream_body_too_large");
    expect(result.output).toEqual([]);
    expect(cancelCalls).toBe(1);
  });

  it("streaming non-SSE anomaly: oversized body returns a 502 and cancels the body", async () => {
    const { response, cancelCalls } = trackedResponse(["<html><body>secret</body></html>"], { "content-type": "text/html", ...oversizedHeaders });

    const result = await handleStreamingResponse(streamingContext(response));

    expect(result.success).toBe(false);
    expect(result.response.status).toBe(502);
    const json = await result.response.json();
    expect(json.error.message).toBe(UPSTREAM_BODY_TOO_LARGE_MESSAGE);
    expect(JSON.stringify(json)).not.toContain("secret");
    expect(cancelCalls()).toBe(1);
  });

  it("streaming non-SSE anomaly: an under-limit body keeps the existing sanitised behaviour", async () => {
    const { response } = trackedResponse(["<html><title>Upstream 500</title></html>"], { "content-type": "text/html" });

    const result = await handleStreamingResponse(streamingContext(response));

    expect(result.success).toBe(false);
    const json = await result.response.json();
    expect(json.error.message).toContain("Upstream 500");
  });
});
