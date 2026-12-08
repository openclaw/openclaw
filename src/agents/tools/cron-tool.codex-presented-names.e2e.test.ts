import { Type } from "typebox";
import { expect, it } from "vitest";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.js";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.js";
import { captureRuntimeConfigAsyncReader } from "../../config/config.js";
import type { CronJob } from "../../cron/types.js";
import { captureFinalCodexCronCreatorToolAllowlist } from "../../plugin-sdk/codex-mcp-projection.js";
import { getPluginToolMeta, setPluginToolMeta } from "../../plugins/tool-metadata.js";
import { createCronScheduledToolProjection } from "../exec-tool-target-pinning.js";
import type { AnyAgentTool } from "./common.js";
import { createCronTool } from "./cron-tool.js";
import type { CronToolOptions } from "./cron-tool.types.js";

async function cliJson<T>(instance: OpenClawTestInstance, args: string[]): Promise<T> {
  const result = await instance.cli(
    [...args, "--url", instance.url, "--token", instance.gatewayToken, "--json"],
    { timeoutMs: 30_000 },
  );
  expect(result.code, `${result.stderr}\n${result.stdout}`).toBe(0);
  return JSON.parse(result.stdout) as T;
}

function mcpTool(serverName: string, toolName: string): AnyAgentTool {
  const tool = {
    name: `${serverName}__${toolName}`,
    label: `${serverName}__${toolName}`,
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
}

async function codexAutomationsTool(
  mcpTools = [mcpTool("crm", "orders_query"), mcpTool("crm", "orders_summary")],
) {
  const creatorToolAllowlist: NonNullable<CronToolOptions["creatorToolAllowlist"]> = [];
  const creatorToolAllowlistCaptureRef: NonNullable<
    CronToolOptions["creatorToolAllowlistCaptureRef"]
  > = {};
  await captureFinalCodexCronCreatorToolAllowlist(
    creatorToolAllowlist,
    creatorToolAllowlistCaptureRef,
    mcpTools,
    {
      nativeToolSurfaceEnabled: true,
      nativeMcpServerNames: mcpTools.flatMap(
        (tool) => getPluginToolMeta(tool)?.mcp?.serverName ?? [],
      ),
    },
  );
  return createCronTool({
    creatorToolAllowlist,
    creatorToolAllowlistCaptureRef,
    execOverrides: { host: "gateway", security: "full", ask: "off" },
    sandboxed: false,
  });
}

it("saves Codex-presented tool names under canonical names through a real Gateway, and refuses unmapped names or incomplete globs without saving", async () => {
  const instance = await createOpenClawTestInstance({
    name: "cron-codex-presented-names",
    env: { OPENCLAW_SKIP_CRON: undefined },
    config: {
      gateway: { mode: "local" },
      tools: { exec: { host: "gateway", security: "full", ask: "off" } },
      cron: { enabled: true },
    },
  });
  await runQaGatewayFixture(
    async () => {
      await instance.startGateway();
      instance.state.applyEnv();
      await captureRuntimeConfigAsyncReader()();
      const tool = await codexAutomationsTool();
      const gateway = { gatewayUrl: instance.url, gatewayToken: instance.gatewayToken };
      const job = (name: string, toolsAllow: string[]) => ({
        name,
        enabled: false,
        schedule: { kind: "cron", expr: "0 9 1 1 *", tz: "UTC" },
        sessionTarget: "isolated",
        delivery: { mode: "none" },
        payload: { kind: "agentTurn", message: "Count delivered orders.", toolsAllow },
      });
      const list = async () =>
        (await cliJson<{ jobs: CronJob[] }>(instance, ["cron", "list", "--all"])).jobs;

      await tool.execute("presented-names", {
        action: "add",
        ...gateway,
        job: job("orders count", ["exec_command", "mcp__crm__orders_query"]),
      });
      const saved = (await list()).find((entry) => entry.name === "orders count");
      expect(saved?.enabled).toBe(false);
      expect(saved?.payload).toMatchObject({ toolsAllow: ["crm__orders_query", "exec"] });

      await tool.execute("presented-glob", {
        action: "add",
        ...gateway,
        job: job("orders glob", ["mcp__crm__*"]),
      });
      const glob = (await list()).find((entry) => entry.name === "orders glob");
      expect(glob?.payload).toMatchObject({
        toolsAllow: ["crm__orders_query", "crm__orders_summary"],
      });

      const execTool = {
        name: "exec",
        label: "exec",
        description: "exec",
        parameters: Type.Object({}),
        execute: async () => ({ content: [], details: {} }),
      } satisfies AnyAgentTool;
      const withGatewayShell = await codexAutomationsTool([
        createCronScheduledToolProjection(execTool, () => {}, "exec", {
          kind: "exec",
          name: "gateway_exec",
          description: "Gateway shell",
          followupText: "Use gateway_process for follow-up.",
        }),
        mcpTool("crm", "orders_query"),
      ]);
      await withGatewayShell.execute("presented-shell-beside-gateway-shell", {
        action: "add",
        ...gateway,
        job: job("orders shell", ["exec_command"]),
      });
      const shell = (await list()).find((entry) => entry.name === "orders shell");
      expect(shell?.payload).toMatchObject({ toolsAllow: ["exec"] });

      const before = (await list()).length;
      for (const selector of ["mcp__other__orders_query", "mcp__crm__orders_delete"]) {
        await expect(
          tool.execute("unmapped", {
            action: "add",
            ...gateway,
            job: job(`refused ${selector}`, ["exec_command", selector]),
          }),
        ).rejects.toThrow(`"${selector}" cannot be carried from this creator turn`);
      }
      const mixed = await codexAutomationsTool([
        mcpTool("crm", "orders_query"),
        mcpTool("wispr-flow", "search"),
        mcpTool("billing", "orders-query"),
      ]);
      await expect(
        mixed.execute("cross-server-glob", {
          action: "add",
          ...gateway,
          job: job("refused mcp__*", ["mcp__*"]),
        }),
      ).rejects.toThrow('"mcp__*" cannot be carried from this creator turn');
      expect(await list()).toHaveLength(before);
    },
    () => instance.cleanup(),
  );
});
