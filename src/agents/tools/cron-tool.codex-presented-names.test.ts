import { Type } from "typebox";
import { expect, it } from "vitest";
import { captureFinalCodexCronCreatorToolAllowlist } from "../../plugin-sdk/codex-mcp-projection.js";
import { setPluginToolMeta } from "../../plugins/tool-metadata.js";
import type { AnyAgentTool } from "./common.js";
import {
  callGatewayMock,
  executeCron,
  installCronToolTestFixture,
  readGatewayCall,
} from "./cron-tool.test-support.js";
import type { CronToolOptions } from "./cron-tool.types.js";

installCronToolTestFixture();

/** A Codex creator turn: native shell plus one configured MCP tool on a natively projected server. */
async function codexCreator(): Promise<Parameters<typeof executeCron>[1]> {
  const ordersQuery = {
    name: "crm__orders_query",
    label: "crm__orders_query",
    description: "orders_query from crm",
    parameters: Type.Object({}),
    execute: async () => ({ content: [], details: {} }),
  } satisfies AnyAgentTool;
  setPluginToolMeta(ordersQuery, {
    pluginId: "bundle-mcp",
    optional: false,
    mcp: {
      serverName: "crm",
      safeServerName: "crm",
      toolName: "orders_query",
      operation: "tool",
    },
  });
  const creatorToolAllowlist: NonNullable<CronToolOptions["creatorToolAllowlist"]> = [];
  const creatorToolAllowlistCaptureRef: NonNullable<
    CronToolOptions["creatorToolAllowlistCaptureRef"]
  > = {};
  await captureFinalCodexCronCreatorToolAllowlist(
    creatorToolAllowlist,
    creatorToolAllowlistCaptureRef,
    [ordersQuery],
    { nativeToolSurfaceEnabled: true, nativeMcpServerNames: ["crm"] },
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
