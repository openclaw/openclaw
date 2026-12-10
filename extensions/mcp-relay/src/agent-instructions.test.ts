import { describe, expect, it } from "vitest";
import { resolveMcpRelayAgentInstructions } from "../index.js";

describe("MCP relay agent instructions", () => {
  it("adds turn-local context only for the admitted message.send operation", () => {
    expect(
      resolveMcpRelayAgentInstructions("Prefer concise replies.", "plugin:mcp-relay:message.send"),
    ).toEqual({ prependContext: "Prefer concise replies." });
    expect(
      resolveMcpRelayAgentInstructions("Prefer concise replies.", "plugin:mcp-relay:status"),
    ).toBeUndefined();
    expect(resolveMcpRelayAgentInstructions("Prefer concise replies.", undefined)).toBeUndefined();
    expect(
      resolveMcpRelayAgentInstructions(undefined, "plugin:mcp-relay:message.send"),
    ).toBeUndefined();
  });
});
