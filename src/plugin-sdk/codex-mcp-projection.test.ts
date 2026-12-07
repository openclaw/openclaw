import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import {
  gateAgentToolExecution,
  markAgentToolExecutionUnavailable,
} from "../agents/agent-tool-availability.js";
import { copyAgentToolMetadata } from "../agents/agent-tool-metadata.js";
import { createCronScheduledToolProjection } from "../agents/exec-tool-target-pinning.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import {
  capCronJobToolsAllowOnCreate,
  cronCreateRequiresCreatorAuthority,
  resolveCronCreatorExecToolTarget,
} from "../agents/tools/cron-tool-creator-cap.js";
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

  it.each([false, true])(
    "saves native shell aliases without losing Gateway pins (alias=%s)",
    async (gatewayAlias) => {
      const tools: Array<string | { name: string; pluginId?: string }> = [];
      const captureRef: { value?: { version: 1; source: "final-executable-surface" } } = {};
      const exec = {
        name: "exec",
        label: "Shell",
        description: "Run a command",
        parameters: Type.Object({}),
        execute: async () => ({ content: [], details: {} }),
      } satisfies AnyAgentTool;
      const surface = gatewayAlias
        ? [
            createCronScheduledToolProjection(exec, () => {}, "exec", {
              kind: "exec",
              name: "gateway_exec",
              description: "Gateway shell",
              followupText: "Use gateway_process for follow-up.",
              ask: "always",
            }),
          ]
        : [];
      await projection.captureFinalCodexCronCreatorToolAllowlist(tools, captureRef, surface, {
        nativeToolSurfaceEnabled: true,
      });

      const job = {
        payload: {
          kind: "agentTurn",
          toolsAllow: gatewayAlias ? ["exec_command", "gateway_exec"] : ["exec_command"],
        },
      };
      expect(cronCreateRequiresCreatorAuthority(job, tools)).toBe(false);
      capCronJobToolsAllowOnCreate(job, tools);
      expect(job.payload.toolsAllow).toEqual(["exec"]);
      expect(resolveCronCreatorExecToolTarget(tools)).toEqual(
        gatewayAlias ? { host: "gateway", ask: "always" } : undefined,
      );
      expect(tools).toContainEqual({ name: "read" });
    },
  );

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

  it("does not invent native authority when Codex code mode is disabled", async () => {
    const tools: Array<string | { name: string; pluginId?: string }> = [];
    const captureRef: { value?: { version: 1; source: "final-executable-surface" } } = {};

    await projection.captureFinalCodexCronCreatorToolAllowlist(tools, captureRef, [], {
      nativeToolSurfaceEnabled: false,
    });

    expect(tools).toEqual([]);
    expect(() =>
      capCronJobToolsAllowOnCreate(
        {
          payload: { kind: "agentTurn", toolsAllow: ["exec_command"] },
        },
        tools,
      ),
    ).toThrow('"exec_command" cannot be carried');
  });
});
