import { Type } from "typebox";
import { expect, it } from "vitest";
import { captureFinalCodexCronCreatorToolAllowlist } from "../../plugin-sdk/codex-mcp-projection.js";
import { getPluginToolMeta, setPluginToolMeta } from "../../plugins/tool-metadata.js";
import { createCronScheduledToolProjection } from "../exec-tool-target-pinning.js";
import type { AnyAgentTool } from "./common.js";
import {
  callGatewayMock,
  executeCron,
  installCronToolTestFixture,
  readGatewayCall,
} from "./cron-tool.test-support.js";
import type { CronToolOptions } from "./cron-tool.types.js";

installCronToolTestFixture();

function mcpTool(
  serverName: string,
  toolName: string,
  name = `${serverName}__${toolName}`,
): AnyAgentTool {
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
}

async function codexCreator(
  mcpTools: AnyAgentTool[] = [mcpTool("crm", "orders_query")],
): Promise<Parameters<typeof executeCron>[1]> {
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
  return {
    agentSessionKey: "agent:main:main",
    creatorToolAllowlist,
    creatorToolAllowlistCaptureRef,
  };
}

function job(toolsAllow: string[]) {
  return {
    name: "Orders count",
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "isolated",
    payload: { kind: "agentTurn", message: "Count delivered orders.", toolsAllow },
  };
}

it("saves a Codex creator's model-visible tool names under their canonical names", async () => {
  await executeCron(
    { action: "add", job: job(["exec_command", "mcp__crm__orders_query"]) },
    await codexCreator(),
  );
  const request = readGatewayCall();
  expect(request.method).toBe("cron.add");
  expect(request.params).toMatchObject({
    payload: { toolsAllow: ["crm__orders_query", "exec"] },
  });
});

it.each([["mcp__other__orders_query"], ["mcp__crm__orders_delete"], ["shell"]])(
  "refuses %s, which the Codex creator turn never captured, without saving",
  async (selector) => {
    await expect(
      executeCron({ action: "add", job: job([selector]) }, await codexCreator()),
    ).rejects.toThrow(`"${selector}" cannot be carried from this creator turn`);
    expect(callGatewayMock.mock.calls.filter(([call]) => call?.method === "cron.add")).toEqual([]);
  },
);

it("saves every native MCP tool a Codex `mcp__*` glob names when Codex keeps all names verbatim", async () => {
  await executeCron(
    { action: "add", job: job(["mcp__*"]) },
    await codexCreator([mcpTool("crm", "orders_query"), mcpTool("billing", "status")]),
  );
  expect(readGatewayCall().params).toMatchObject({
    payload: { toolsAllow: ["crm__orders_query", "billing__status"] },
  });
});

it("refuses a Codex `mcp__*` glob, without saving a subset, when Codex rewrites another server's tool names", async () => {
  const creator = await codexCreator([
    mcpTool("crm", "orders_query"),
    mcpTool("wispr-flow", "search"),
    mcpTool("billing", "orders-query"),
  ]);
  await expect(executeCron({ action: "add", job: job(["mcp__*"]) }, creator)).rejects.toThrow(
    '"mcp__*" cannot be carried from this creator turn',
  );
  expect(callGatewayMock.mock.calls.filter(([call]) => call?.method === "cron.add")).toEqual([]);
});

it.each([["exec_command"], ["gateway_exec"]])(
  "saves %s as exec when the Codex creator turn also has the Gateway shell",
  async (selector) => {
    const exec = {
      name: "exec",
      label: "exec",
      description: "exec",
      parameters: Type.Object({}),
      execute: async () => ({ content: [], details: {} }),
    } satisfies AnyAgentTool;
    const gatewayExec = createCronScheduledToolProjection(exec, () => {}, "exec", {
      kind: "exec",
      name: "gateway_exec",
      description: "Gateway shell",
      followupText: "Use gateway_process for follow-up.",
    });
    await executeCron(
      { action: "add", job: job([selector]) },
      await codexCreator([gatewayExec, mcpTool("crm", "orders_query")]),
    );
    expect(readGatewayCall().params).toMatchObject({ payload: { toolsAllow: ["exec"] } });
  },
);

it("refuses a Codex MCP name that two native servers share after normalization, without saving either", async () => {
  const creator = await codexCreator([
    mcpTool("CRM", "orders_query", "CRM__orders_query"),
    mcpTool("crm", "orders_query", "crm-2__orders_query"),
  ]);
  await expect(
    executeCron({ action: "add", job: job(["mcp__crm__orders_query"]) }, creator),
  ).rejects.toThrow('"mcp__crm__orders_query" cannot be carried from this creator turn');
  expect(callGatewayMock.mock.calls.filter(([call]) => call?.method === "cron.add")).toEqual([]);
});
