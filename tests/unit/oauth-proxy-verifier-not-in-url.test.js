// The PKCE verifier must never ride in a URL: access logs and reverse proxies
// record request URLs. Loopback-proxy sessions are registered by POST body.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const read = (relative) => readFileSync(new URL(relative, import.meta.url), "utf8");
const modal = read("../../src/shared/components/OAuthModal.js");
const route = read("../../src/app/api/oauth/[provider]/[action]/route.js");

describe("OAuth loopback proxy sessions", () => {
  it("test_modal_when_starting_a_proxy_never_puts_the_verifier_in_a_url", () => {
    expect(modal).not.toMatch(/searchParams\.set\(["']code_verifier["']/);
  });

  it("test_route_when_starting_a_proxy_never_reads_the_verifier_from_a_url", () => {
    expect(route).not.toMatch(/searchParams\.get\(["']code_verifier["']\)/);
  });

  it.each(["codex", "xai", "chatgpt"])("test_register_session_when_%s_is_asked_is_supported", (provider) => {
    expect(route).toContain(`provider === "${provider}"`);
    expect(route).toMatch(/register-session only supported for [^"]*codex\/xai\/chatgpt/);
  });

  it("test_modal_when_registering_a_session_sends_the_verifier_in_the_post_body", () => {
    expect(modal).toMatch(/method: "POST"[\s\S]{0,200}JSON\.stringify\(body\)/);
  });
});
