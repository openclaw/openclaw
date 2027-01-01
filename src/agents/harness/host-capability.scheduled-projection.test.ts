import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { resetAgentRunRegistryForTest } from "../../infra/agent-run-registry.js";
import { buildBackgroundExecFollowUp } from "../bash-tools.exec-output.js";
import {
  createCronScheduledToolProjection,
  readCronScheduledToolProjection,
} from "../exec-tool-target-pinning.js";
import type { AnyAgentTool } from "../tools/common.js";
import { createAdmittedHostCapabilityTestFixture } from "./host-capability.test-support.js";
import { resolveAgentHarnessScheduledToolProjectionCapability } from "./host-private-capabilities.js";

const hosts: Array<Awaited<ReturnType<typeof createAdmittedHostCapabilityTestFixture>>> = [];
async function createHost(runId: string) {
  setRuntimeConfigSnapshot({});
  const host = await createAdmittedHostCapabilityTestFixture({
    runId,
    agentId: "main",
    sessionId: "session-1",
    sessionKey: "agent:main:session-1",
    cwd: "/attempt/worktree",
    workspaceDir: "/workspace",
    currentChannelId: "chat-1",
    messageChannel: "telegram",
  });
  hosts.push(host);
  return host;
}
afterEach(() => {
  for (const host of hosts.splice(0)) {
    host.closeHost();
    host.closeAdmission();
  }
  resetAgentRunRegistryForTest();
  clearRuntimeConfigSnapshot();
});

describe("agent harness scheduled tool projection", () => {
  it("issues scheduled shell projections only from this host-created tool surface", async () => {
    const host = await createHost("run-scheduled-tool-projection");
    expect(
      resolveAgentHarnessScheduledToolProjectionCapability({
        hostCapabilities: host.hostCapabilities,
        ownerPluginId: "other-harness",
      }),
    ).toBeUndefined();
    const sourceTools = (await host.hostCapabilities.createToolSurfaceAsync?.({})) ?? [];
    const execTool = sourceTools.find((tool) => tool.name === "exec");
    const createProjection = resolveAgentHarnessScheduledToolProjectionCapability({
      hostCapabilities: host.hostCapabilities,
      ownerPluginId: "codex",
    });
    if (!execTool || !createProjection) {
      throw new Error("expected host-created exec projection test surface");
    }
    const projection = {
      kind: "exec" as const,
      name: "gateway_exec",
      description: "Gateway exec",
      processToolName: "gateway_process",
    };
    const alias = createProjection(execTool, projection);
    expect(readCronScheduledToolProjection(alias)).toEqual({
      targetTool: "exec",
      execTarget: { host: "gateway" },
    });

    expect(readCronScheduledToolProjection({ ...alias })).toBeUndefined();

    const renamedAlias = { ...alias };
    Object.assign(alias, { execute: async () => ({ content: [], details: {} }) });
    expect(() => readCronScheduledToolProjection(alias)).toThrow("changed after host creation");
    Object.assign(alias, { execute: renamedAlias.execute });

    const forgedExecute = async () => ({ content: [], details: {} });
    const sourceExecute = execTool.execute;
    execTool.execute = forgedExecute;
    expect(() => createProjection(execTool, projection)).toThrow(
      "was not created by this host capability",
    );
    execTool.execute = sourceExecute;

    const pluginExec = { ...execTool, name: "exec" };
    const [boundPluginExec] = host.hostCapabilities.bindToolSurface([pluginExec]);
    expect(() => createProjection(boundPluginExec!, projection)).toThrow(
      "was not created by this host capability",
    );

    const nonShellTool = sourceTools.find(
      (tool) => tool.name !== "exec" && tool.name !== "process",
    );
    if (!nonShellTool) {
      throw new Error("expected a non-shell host-created tool");
    }
    nonShellTool.name = "exec";
    expect(() => createProjection(nonShellTool, projection)).toThrow(
      "was not created by this host capability",
    );

    host.closeHost();
    expect(() => readCronScheduledToolProjection(alias)).toThrow();
  });

  it.each([
    ["gateway_process", "Use gateway_process (list/poll/", true],
    [undefined, "do not start it again", false],
  ])(
    "constructs scheduled exec projections with host-owned policy (%s)",
    async (processToolName, guidance, canPoll) => {
      const followUp = buildBackgroundExecFollowUp({}, undefined, ["other (echo $&)"]);
      const execute = vi.fn(async () => ({
        content: [
          {
            type: "text" as const,
            text: `Command still running. ${followUp}`,
          },
        ],
        details: { status: "running", followUp },
      }));
      const source = {
        name: "exec",
        label: "Exec",
        description: "exec",
        parameters: Type.Object({}),
        execute,
      } satisfies AnyAgentTool;
      const alias = createCronScheduledToolProjection(source, () => {}, "exec", {
        kind: "exec",
        name: "gateway_exec",
        description: "Gateway exec",
        processToolName,
        ask: "always",
      });

      const result = await alias.execute("call-1", {
        command: "echo safe",
        security: "full",
        ask: "off",
      });

      expect(execute).toHaveBeenCalledWith(
        "call-1",
        { command: "echo safe", host: "gateway", ask: "always" },
        undefined,
        undefined,
      );
      expect(readCronScheduledToolProjection(alias)).toEqual({
        targetTool: "exec",
        execTarget: { host: "gateway", ask: "always" },
      });
      const { followUp: retargeted } = result.details as { followUp: string };
      expect(result.content).toEqual([
        { type: "text", text: `Command still running. ${retargeted}` },
      ]);
      expect(retargeted).toContain(guidance);
      expect(retargeted.includes("use poll with a timeout")).toBe(canPoll);
      expect(retargeted).not.toMatch(/\bprocess (?:\(|kill)/);
    },
  );
});
