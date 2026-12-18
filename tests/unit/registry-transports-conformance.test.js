// Registry transports[] conformance: the shape every multi-wire provider must
// keep so the router can pick the transport matching the client's wire and
// skip translation.
//
// Purpose: one checked definition of a well-formed transports[] entry instead
// of 16 hand-written variants.
// Consumer: resolveTransport() / chatCore transport selection and the
// per-model targetFormat guard.
// Test contract: declarations only (no network). Default auth and Anthropic
// headers are filled in by the executor per wire, so a missing `auth` block is
// not a violation.
import { describe, expect, it } from "vitest";
import REGISTRY from "../../open-sse/providers/registry/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const CHAT_WIRES = new Set([FORMATS.OPENAI, FORMATS.CLAUDE, FORMATS.OPENAI_RESPONSES]);
// A transport may omit baseUrl only when the executor resolves the endpoint at
// request time (region-dynamic). Add to this list with a reason, never silently.
const BASE_URL_RESOLVED_BY_EXECUTOR = { "xiaomi-tokenplan": ["openai", "claude"] };
const multiWire = REGISTRY.filter((entry) => entry.transports?.length > 1);

describe("registry transports[] conformance", () => {
  it("test_multi_wire_providers_when_listed_are_not_empty", () => {
    expect(multiWire.length).toBeGreaterThan(0);
  });

  describe.each(multiWire.map((entry) => [entry.id, entry]))("%s", (_id, entry) => {
    const formats = entry.transports.map((transport) => transport.format);

    it("test_transports_when_declared_use_known_chat_wires", () => {
      for (const format of formats) expect(CHAT_WIRES.has(format)).toBe(true);
    });

    it("test_transports_when_declared_have_one_https_endpoint_per_wire", () => {
      expect(new Set(formats).size).toBe(formats.length);
      for (const transport of entry.transports) {
        if (transport.baseUrl) expect(transport.baseUrl).toMatch(/^https:\/\//);
        else expect(BASE_URL_RESOLVED_BY_EXECUTOR[entry.id] || []).toContain(transport.format);
      }
    });

    it("test_main_transport_when_declared_is_one_of_the_transports", () => {
      const main = entry.transport?.format || FORMATS.OPENAI;
      expect(formats).toContain(main);
    });

    it("test_model_pins_when_declared_point_at_a_declared_wire", () => {
      for (const model of entry.models || []) {
        if (model.targetFormat) expect(formats).toContain(model.targetFormat);
        for (const format of model.supportedFormats || []) expect(formats).toContain(format);
      }
    });
  });
});
