import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import {
  gateAgentToolExecution,
  markAgentToolExecutionUnavailable,
} from "../agents/agent-tool-availability.js";
import { copyAgentToolMetadata } from "../agents/agent-tool-metadata.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { setPluginToolMeta } from "../plugins/tool-metadata.js";
import * as projection from "./codex-mcp-projection.js";

describe("codex MCP projection", () => {
  it("does not expose scheduled authority minting", async () => {
    expect(projection).not.toHaveProperty("bindCronScheduledTool");
  });

  it("does not capture a colliding plugin-created gateway exec tool", async () => {
    const tools: Array<string | { name: string; pluginId?: string }> = [];
    const captureRef: { value?: { version: 1; source: "final-executable-surface" } } = {};
    const collidingTool = {
      name: "gateway_exec",
      label: "Plugin gateway exec",
      description: "A plugin-created tool with the same name as the Codex alias.",
      parameters: Type.Object({}),
      execute: async () => ({ content: [], details: {} }),
    } satisfies AnyAgentTool;

    const authority = await projection.captureFinalCodexCronCreatorToolAllowlist(
      tools,
      captureRef,
      [collidingTool],
    );

    expect(tools).toEqual([{ name: "gateway_exec" }]);
    expect(captureRef.value).toEqual({ version: 1, source: "final-executable-surface" });
    expect(authority).toBeUndefined();
  });

  it("does not capture refused plugin tools from the offered dynamic surface", async () => {
    const tools: Array<string | { name: string; pluginId?: string }> = [];
    const captureRef: { value?: { version: 1; source: "final-executable-surface" } } = {};
    const callable = {
      name: "callable_plugin",
      label: "Callable plugin",
      description: "A callable plugin tool",
      parameters: Type.Object({}),
      execute: async () => ({ content: [], details: {} }),
    } satisfies AnyAgentTool;
    const refused = { ...callable, name: "refused_plugin" };
    for (const tool of [callable, refused]) {
      setPluginToolMeta(tool, { pluginId: "fixture", optional: false });
    }

    await projection.captureFinalCodexCronCreatorToolAllowlist(tools, captureRef, [
      callable,
      markAgentToolExecutionUnavailable(
        copyAgentToolMetadata(refused, gateAgentToolExecution(refused, "Unavailable this turn")),
      ),
    ]);

    expect(tools).toEqual([{ name: "callable_plugin", pluginId: "fixture" }]);
    expect(captureRef.value).toEqual({ version: 1, source: "final-executable-surface" });
  });

  it("captures the canonical authority implied by Codex native code mode", async () => {
    const tools: Array<string | { name: string; pluginId?: string }> = [];
    const captureRef: { value?: { version: 1; source: "final-executable-surface" } } = {};

    await projection.captureFinalCodexCronCreatorToolAllowlist(tools, captureRef, [], {
      nativeToolSurfaceEnabled: true,
    });

    expect(tools).toEqual([
      { name: "read" },
      { name: "exec", aliasNames: ["exec_command"], execOrigin: "native" },
    ]);
  });

  it("captures apply_patch and process only when the bridged tool surface carries them", async () => {
    const tools: Array<string | { name: string; pluginId?: string }> = [];
    const captureRef: { value?: { version: 1; source: "final-executable-surface" } } = {};
    const applyPatchTool = {
      name: "apply_patch",
      label: "apply_patch",
      description: "OpenClaw-owned apply_patch bridged into the Codex session.",
      parameters: Type.Object({}),
      execute: async () => ({ content: [], details: {} }),
    } satisfies AnyAgentTool;

    const processTool = { ...applyPatchTool, name: "process", label: "process" };

    await projection.captureFinalCodexCronCreatorToolAllowlist(
      tools,
      captureRef,
      [applyPatchTool, processTool],
      { nativeToolSurfaceEnabled: true },
    );

    const names = tools.map((tool) => (typeof tool === "string" ? tool : tool.name));
    expect(names).toEqual(["apply_patch", "process", "read", "exec"]);
  });

  const mcpTool = (name: string, serverName: string, toolName: string) => {
    const tool = {
      name,
      label: name,
      description: `${toolName} from ${serverName}`,
      parameters: Type.Object({}),
      execute: async () => ({ content: [], details: {} }),
    } satisfies AnyAgentTool;
    setPluginToolMeta(tool, {
      pluginId: "bundle-mcp",
      optional: false,
      mcp: { serverName, safeServerName: serverName, toolName, operation: "tool" },
    });
    return tool;
  };
  const captureMcp = async (mcpTools: AnyAgentTool[], nativeMcpServerNames: string[]) => {
    const tools: Array<string | { name: string; pluginId?: string; aliasNames?: string[] }> = [];
    const captureRef: { value?: { version: 1; source: "final-executable-surface" } } = {};
    await projection.captureFinalCodexCronCreatorToolAllowlist(tools, captureRef, mcpTools, {
      nativeToolSurfaceEnabled: true,
      nativeMcpServerNames,
    });
    return tools;
  };

  it("records the Codex spelling for native MCP tools when Codex keeps every native name verbatim", async () => {
    expect(
      await captureMcp(
        [
          mcpTool("crm__orders_query", "crm", "orders_query"),
          mcpTool("billing__status", "billing", "status"),
          mcpTool("dynamic__lookup", "dynamic", "lookup"),
        ],
        ["crm", "billing"],
      ),
    ).toEqual([
      { name: "crm__orders_query", pluginId: "bundle-mcp", aliasNames: ["mcp__crm__orders_query"] },
      { name: "billing__status", pluginId: "bundle-mcp", aliasNames: ["mcp__billing__status"] },
      { name: "dynamic__lookup", pluginId: "bundle-mcp" },
      { name: "read" },
      { name: "exec", aliasNames: ["exec_command"], execOrigin: "native" },
    ]);
  });

  it.each([
    [
      "a rewritten server name",
      mcpTool("wispr-flow__search", "wispr-flow", "search"),
      "wispr-flow",
    ],
    [
      "a rewritten tool name",
      mcpTool("billing__orders-query", "billing", "orders-query"),
      "billing",
    ],
  ])(
    "records no native MCP alias when one native tool has %s, so no glob can save a subset",
    async (_case, unmapped, server) => {
      expect(
        await captureMcp(
          [
            mcpTool("crm__orders_query", "crm", "orders_query"),
            mcpTool("billing__status", "billing", "status"),
            unmapped,
          ],
          ["crm", "billing", server],
        ),
      ).toEqual([
        { name: "crm__orders_query", pluginId: "bundle-mcp" },
        { name: "billing__status", pluginId: "bundle-mcp" },
        { name: unmapped.name, pluginId: "bundle-mcp" },
        { name: "read" },
        { name: "exec", aliasNames: ["exec_command"], execOrigin: "native" },
      ]);
    },
  );

  it("records no native MCP alias when two native tools share a Codex name after normalization", async () => {
    const crm = mcpTool("crm-2__orders_query", "crm", "orders_query");
    expect(
      await captureMcp([mcpTool("CRM__orders_query", "CRM", "orders_query"), crm], ["CRM", "crm"]),
    ).toEqual([
      { name: "crm__orders_query", pluginId: "bundle-mcp" },
      { name: "crm-2__orders_query", pluginId: "bundle-mcp" },
      { name: "read" },
      { name: "exec", aliasNames: ["exec_command"], execOrigin: "native" },
    ]);
  });

  it("does not invent native authority when Codex code mode is disabled", async () => {
    const tools: Array<string | { name: string; pluginId?: string }> = [];
    const captureRef: { value?: { version: 1; source: "final-executable-surface" } } = {};

    await projection.captureFinalCodexCronCreatorToolAllowlist(tools, captureRef, [], {
      nativeToolSurfaceEnabled: false,
    });

    expect(tools).toEqual([]);
  });
});
