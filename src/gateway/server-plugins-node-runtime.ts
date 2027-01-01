import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import { isNodeCommandAllowed, resolveNodeCommandAllowlist } from "./node-command-policy.js";
import { type GatewayNodeDuplexInvoke, openOwnedGatewayNodeDuplex } from "./node-duplex-invoke.js";
import type { GatewayContextResolver, GatewayRequestContext } from "./server-methods/types.js";
import { getInProcessGatewayRequestContext } from "./server-plugin-in-process-dispatch.js";

export function hasInProcessGatewayContext(
  resolveGatewayContext?: GatewayContextResolver,
): boolean {
  return Boolean(getInProcessGatewayRequestContext(resolveGatewayContext));
}

export async function openGatewayNodeDuplex(options: {
  params: Parameters<PluginRuntime["nodes"]["openDuplex"]>[0];
  invokeNode: GatewayNodeDuplexInvoke;
  resolveGatewayContext?: GatewayContextResolver;
  runtimeLifetime?: AbortSignal;
}): ReturnType<PluginRuntime["nodes"]["openDuplex"]> {
  const { params, resolveGatewayContext, runtimeLifetime, invokeNode } = options;
  const scope = getPluginRuntimeGatewayRequestScope();
  if (!scope?.pluginId?.trim()) {
    throw new Error("Plugin node duplex commands require an active owning plugin identity.");
  }
  const registry = scope.pluginRegistry;
  const record = registry?.plugins.find((entry) => entry.id === scope.pluginId);
  const registrations = registry?.nodeHostCommands.filter(
    (entry) => entry.command.command === params.command,
  );
  if (
    !registry ||
    !record ||
    registrations?.length !== 1 ||
    registrations[0]?.pluginId !== scope.pluginId ||
    (registrations[0]?.command.duplex !== true && registrations[0]?.command.duplex !== "optional")
  ) {
    throw new Error(
      `Node command "${params.command}" must be registered exactly once by plugin "${scope.pluginId}" and declare duplex: true or "optional".`,
    );
  }
  const callerIdentity = scope.client?.internal?.agentRuntimeIdentity;
  const context = getInProcessGatewayRequestContext(resolveGatewayContext);
  if (!context?.nodeRegistry) {
    throw new Error("Plugin node duplex commands require an active Gateway node registry.");
  }
  return await openOwnedGatewayNodeDuplex({
    params,
    invokeNode,
    sendInvokeInput: (invokeId, frame) => context.nodeRegistry.sendInvokeInput(invokeId, frame),
    signal: AbortSignal.any(
      [runtimeLifetime, getPluginInstance(record)?.lifecycle.signal, params.signal].filter(
        (candidate): candidate is AbortSignal => candidate !== undefined,
      ),
    ),
    assertCurrent() {
      if (
        (resolveGatewayContext && resolveGatewayContext() !== context) ||
        (callerIdentity && context.validateAgentRuntimeApprovalAuthority?.(callerIdentity) !== true)
      ) {
        throw new Error(
          "Plugin Gateway runtime or delegated run ended. Open a new node duplex channel.",
        );
      }
    },
  });
}

export function projectGatewayRuntimeNodes(
  nodes: unknown[],
  context: GatewayRequestContext | undefined,
): unknown[] {
  return nodes.map((node) => {
    if (
      !node ||
      typeof node !== "object" ||
      Array.isArray(node) ||
      !context?.nodeRegistry?.get ||
      !context.getRuntimeConfig
    ) {
      return node;
    }
    const nodeRecord = node as Record<string, unknown>;
    const nodeId = typeof nodeRecord.nodeId === "string" ? nodeRecord.nodeId : "";
    const liveNode = nodeId ? context.nodeRegistry.get(nodeId) : undefined;
    if (!liveNode) {
      return node;
    }
    const allowlist = resolveNodeCommandAllowlist(context.getRuntimeConfig(), {
      ...liveNode,
      approvedCommands: liveNode.commands,
    });
    const invocableCommands = liveNode.commands.filter(
      (command) =>
        isNodeCommandAllowed({
          command,
          declaredCommands: liveNode.commands,
          allowlist,
        }).ok,
    );
    return Object.assign({}, nodeRecord, { invocableCommands });
  });
}
