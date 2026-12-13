import { describe, expect, it } from "vitest";

import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";
import { prepareClaudeRequest } from "../../open-sse/translator/formats/claude.js";

describe("MiniMax-M4 capabilities, thinking effort, and tool_addition handling", () => {
  it("declares MiniMax-M4 capabilities for all four minimax providers (global/CN API and OAuth)", () => {
    for (const provider of ["minimax", "minimax-cn"]) {
      const apiCaps = getCapabilitiesForModel(provider, "MiniMax-M4");
      expect(apiCaps).toMatchObject({
        vision: true,
        reasoning: true,
        // Upstream 7bf4dac6 owns the API-key M4 entry: published 262144 output
        // cap and adaptive thinking with output_config.effort.
        thinkingFormat: "claude-adaptive",
        thinkingCanDisable: false,
        contextWindow: 1_000_000,
        maxOutput: 262144,
      });
    }

    for (const provider of ["minimax-code", "minimax-code-global"]) {
      const codeCaps = getCapabilitiesForModel(provider, "MiniMax-M4");
      expect(codeCaps).toMatchObject({
        vision: true,
        reasoning: true,
        thinkingFormat: "claude-adaptive",
        thinkingCanDisable: false,
        contextWindow: 400_000,
        maxOutput: 128000,
      });
    }
  });

  it("forwards thinking effort for MiniMax-M4 and M3.1 on OpenAI and Claude transports", () => {
    const openaiBody = { model: "MiniMax-M4", reasoning_effort: "medium" };
    applyThinking("openai", "MiniMax-M4", openaiBody, "minimax", { mode: "level", level: "medium" });
    // claude-adaptive leaves thinking on MiniMax's adaptive default and keeps the effort.
    expect(openaiBody.thinking).toBeUndefined();
    expect(openaiBody.reasoning_effort).toBe("medium");
    expect(openaiBody.output_config).toBeUndefined();

    const claudeBody = { model: "MiniMax-M4" };
    applyThinking("claude", "MiniMax-M4", claudeBody, "minimax", { mode: "auto" });
    expect(claudeBody.thinking).toBeUndefined();
    expect(claudeBody.output_config).toEqual({ effort: "high" });

    const noneBody = { model: "MiniMax-M3.1-Flash" };
    applyThinking("claude", "MiniMax-M3.1-Flash", noneBody, "minimax", { mode: "none" });
    expect(noneBody.thinking).toEqual({ type: "adaptive" });
    expect(noneBody.output_config).toEqual({ effort: "low" });
  });

  it("preserves output_config on MiniMax-M4 and hoists tool_addition blocks into tools", () => {
    const body = {
      model: "MiniMax-M4",
      output_config: { effort: "high" },
      tools: [{ name: "existing_tool", description: "already there", input_schema: { type: "object", properties: {} } }],
      system: [
        { type: "text", text: "You are helpful." },
        {
          type: "tool_addition",
          tool: {
            definition: {
              name: "added_from_system",
              description: "system tool",
              input_schema: { type: "object", properties: { q: { type: "string" } } },
            },
          },
        },
      ],
      messages: [
        {
          role: "user",
          content: [
            {
              type: "tool_addition",
              tool: { definition: { name: "existing_tool", description: "dup" } },
            },
            {
              type: "tool_addition",
              tool: { definition: { name: "added_from_msg", description: "msg tool" } },
            },
          ],
        },
        {
          role: "user",
          content: [{ type: "text", text: "hello" }],
        },
      ],
    };

    for (const provider of ["minimax", "minimax-cn", "minimax-code", "minimax-code-global"]) {
      const result = prepareClaudeRequest(structuredClone(body), provider);
      expect(result.output_config).toEqual({ effort: "high" });
      expect(result.system.some((b) => b.type === "tool_addition")).toBe(false);
      expect(result.messages).toHaveLength(1);
      expect(result.messages[0].content).toEqual([{ type: "text", text: "hello" }]);
      expect(result.tools.map((t) => t.name)).toEqual([
        "existing_tool",
        "added_from_system",
        "added_from_msg",
      ]);
    }
  });

  it("still drops output_config on older MiniMax models", () => {
    const body = {
      model: "MiniMax-M2.7",
      output_config: { effort: "high" },
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    };
    const result = prepareClaudeRequest(body, "minimax");
    expect(result.output_config).toBeUndefined();
  });
});
