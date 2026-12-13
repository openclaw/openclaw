import { expect, it } from "vitest";
import { classifyAgentToolSource, setPluginToolMeta } from "../../../plugins/tool-metadata.js";
import {
  isAgentToolExecutionAvailable,
  isAgentToolRunPolicyDenied,
} from "../../agent-tool-availability.js";
import type { AnyAgentTool } from "../../agent-tools.types.js";
import { gateEmbeddedAttemptToolsAllow } from "./attempt-tools-allow-gate.js";

it("keeps an omitted MCP tool's source so its catalog id does not change", () => {
  const [kept, omitted] = ["docs__search", "docs__write"].map((name) => {
    const created = {
      name,
      label: name,
      description: name,
      parameters: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text" as const, text: "ran" }], details: {} }),
    } as AnyAgentTool;
    setPluginToolMeta(created, {
      pluginId: "bundle-mcp",
      optional: false,
      mcp: {
        serverName: "docs",
        safeServerName: "docs",
        toolName: name.slice("docs__".length),
        operation: "tool",
      },
    });
    return created;
  });
  const gated = gateEmbeddedAttemptToolsAllow([kept!, omitted!], ["docs__search"]);
  expect(gated[0]).toBe(kept);
  expect(isAgentToolExecutionAvailable(gated[1]!)).toBe(false);
  expect(isAgentToolRunPolicyDenied(gated[1]!)).toBe(true);
  expect(isAgentToolRunPolicyDenied(gated[0]!)).toBe(false);
  expect(classifyAgentToolSource(gated[1]!)).toEqual(classifyAgentToolSource(omitted!));
  expect(classifyAgentToolSource(gated[1]!).source).toBe("mcp");
});
