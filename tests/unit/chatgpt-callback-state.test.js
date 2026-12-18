// A ChatGPT sign-in callback may only change process state once its state
// matches a pending sign-in. Before that, an unauthenticated request (any local
// process or web page can reach the loopback listener) must not be able to
// replace the issued client id used by later authorize URLs and exchanges.
import { afterEach, describe, expect, it } from "vitest";
import {
  CHATGPT_FIXED_PORT,
} from "../../open-sse/config/chatgpt.js";
import {
  clearChatGptSession,
  getChatGptClientId,
  registerChatGptSession,
  rememberChatGptClientId,
  startChatGptProxy,
  stopChatGptProxy,
} from "../../src/lib/oauth/utils/server.js";

const callback = (query) => fetch(`http://127.0.0.1:${CHATGPT_FIXED_PORT}/auth/callback?${query}`);

describe("ChatGPT loopback callback", () => {
  afterEach(() => {
    stopChatGptProxy();
    clearChatGptSession("pending-state");
  });

  it("test_callback_when_state_is_unknown_keeps_the_issued_client_id", async () => {
    rememberChatGptClientId("oaiapp_issued");
    expect((await startChatGptProxy()).success).toBe(true);

    const response = await callback("state=guessed&code=x&client_id=oaiapp_injected");

    expect(response.status).toBe(400);
    expect(getChatGptClientId()).toBe("oaiapp_issued");
  });

  it("test_callback_when_state_is_missing_keeps_the_issued_client_id", async () => {
    rememberChatGptClientId("oaiapp_issued");
    await startChatGptProxy();

    await callback("client_id=oaiapp_injected");

    expect(getChatGptClientId()).toBe("oaiapp_issued");
  });

  it("test_callback_when_state_is_pending_records_the_issued_client_id", async () => {
    rememberChatGptClientId("oaiapp_old");
    await startChatGptProxy();
    registerChatGptSession({
      state: "pending-state",
      codeVerifier: "verifier",
      nonce: "nonce",
      redirectUri: `http://localhost:${CHATGPT_FIXED_PORT}/auth/callback`,
    });

    // The exchange itself fails (no network, no code); the registration is kept.
    await callback("state=pending-state&client_id=oaiapp_new");

    expect(getChatGptClientId()).toBe("oaiapp_new");
  });
});
