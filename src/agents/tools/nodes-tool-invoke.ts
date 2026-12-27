import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { listConnectedNodePluginTools } from "../../gateway/node-plugin-tool-snapshot.js";
import { NODE_MCP_TOOLS_CALL_COMMAND } from "../../infra/node-commands.js";
import { addSafeTimeoutDelayGraceMs } from "../../utils/timer-delay.js";
import { readPositiveIntegerParam } from "./common.js";
import type { GatewayCallOptions } from "./gateway.js";
import { callGatewayTool } from "./gateway.js";

const DEDICATED_TOOL_INVOKE_COMMANDS = new Map([
  ["computer.act", "computer"],
  ["mobile.ui.observe", "mobile_ui"],
  ["mobile.ui.act", "mobile_ui"],
  ["browser.proxy", "browser"],
  ["browser.proxy.upload.v1", "browser"],
]);

export function resolveNodesToolInvokeTimeouts(params: {
  input: Record<string, unknown>;
  gatewayOpts: GatewayCallOptions;
  operationTimeoutMs?: number;
}): { gatewayOpts: GatewayCallOptions; invokeTimeoutMs?: number } {
  const invokeTimeoutMs =
    readPositiveIntegerParam(params.input, "invokeTimeoutMs") ??
    (params.operationTimeoutMs === undefined
      ? undefined
      : addSafeTimeoutDelayGraceMs(
          params.operationTimeoutMs,
          resolveTimeoutMs("agents.nodes-tool-invoke.add-safe-timeout-delay-grace", 30_000),
        ));
  const transportTimeoutMs =
    params.gatewayOpts.timeoutMs ??
    (invokeTimeoutMs === undefined
      ? undefined
      : addSafeTimeoutDelayGraceMs(
          invokeTimeoutMs,
          resolveTimeoutMs("agents.nodes-tool-invoke.add-safe-timeout-delay-grace", 30_000),
        ));
  return {
    gatewayOpts:
      transportTimeoutMs === undefined
        ? params.gatewayOpts
        : { ...params.gatewayOpts, timeoutMs: transportTimeoutMs },
    invokeTimeoutMs,
  };
}

export async function callNodesToolNodeInvoke<T = Record<string, unknown>>(
  gatewayOpts: GatewayCallOptions,
  params: {
    nodeId: string;
    command: string;
    params?: unknown;
    timeoutMs?: number;
    idempotencyKey: string;
    sessionKey?: string;
  },
  options?: { rawInvoke?: boolean },
): Promise<T> {
  const command = normalizeLowercaseStringOrEmpty(params.command);
  const dedicatedTool = DEDICATED_TOOL_INVOKE_COMMANDS.get(command);
  const nodePublishedTool = listConnectedNodePluginTools().some(
    (entry) =>
      entry.nodeId === params.nodeId &&
      normalizeLowercaseStringOrEmpty(entry.descriptor.command) === command,
  );
  if (dedicatedTool || command === NODE_MCP_TOOLS_CALL_COMMAND || nodePublishedTool) {
    const guidance = dedicatedTool
      ? `use the dedicated ${dedicatedTool} tool if available; otherwise this command is disabled by tool policy`
      : "use the matching dedicated agent tool if available; otherwise this command is disabled by tool policy";
    throw new Error(
      options?.rawInvoke
        ? `invokeCommand "${params.command}" cannot be invoked through the generic nodes surface; ${guidance}`
        : `node command "${params.command}" cannot be invoked through the Nodes tool; ${guidance}`,
    );
  }
  return await callGatewayTool<T>("node.invoke", gatewayOpts, params);
}
