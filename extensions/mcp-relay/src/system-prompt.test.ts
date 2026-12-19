import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { describe, expect, it, vi } from "vitest";
import plugin, { resolveMcpRelaySystemPrompt } from "../index.js";

const guidance = "This request comes from another harness through MCP.";

describe("MCP relay system prompt", () => {
  it("adds system context only for the admitted message.send operation", () => {
    expect(resolveMcpRelaySystemPrompt(guidance, "plugin:mcp-relay:message.send")).toEqual({
      appendSystemContext: guidance,
    });
    for (const source of [undefined, "plugin:mcp-relay:status", "plugin:other:message.send"]) {
      expect(resolveMcpRelaySystemPrompt(guidance, source)).toBeUndefined();
    }
    expect(resolveMcpRelaySystemPrompt(undefined, "plugin:mcp-relay:message.send")).toBeUndefined();
  });

  it.each([undefined, "", " "])("does not register a prompt hook for %j", (systemPrompt) => {
    const on = vi.fn();
    plugin.register(
      createTestPluginApi({
        pluginConfig: { systemPrompt },
        on,
      }),
    );
    expect(on).not.toHaveBeenCalled();
  });

  it("registers configured guidance and selects Relay, UI, then Relay independently", () => {
    const on = vi.fn();
    plugin.register(
      createTestPluginApi({
        pluginConfig: { systemPrompt: guidance },
        on,
      }),
    );
    expect(on).toHaveBeenCalledOnce();
    const [name, handler] = on.mock.calls[0]!;
    expect(name).toBe("before_prompt_build");
    const event = { prompt: "plugin:mcp-relay:message.send", messages: [] };
    for (const sourceTool of [
      "plugin:mcp-relay:message.send",
      undefined,
      "plugin:mcp-relay:message.send",
    ]) {
      expect(handler(event, { inputProvenance: { kind: "external_user", sourceTool } })).toEqual(
        sourceTool ? { appendSystemContext: guidance } : undefined,
      );
    }
  });
});
