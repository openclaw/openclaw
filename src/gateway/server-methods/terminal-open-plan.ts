import type { SessionCatalogTerminalPlan } from "../../plugins/session-catalog.js";
import { isNodeCommandAllowed, resolveNodeCommandAllowlist } from "../node-command-policy.js";
import {
  resolveTerminalSpawnPlan,
  type TerminalLaunchPlan,
  type TerminalSpawnPlan,
} from "../terminal/launch.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

export function authorizeTerminalNodeCommand(
  context: GatewayRequestHandlerOptions["context"],
  nodeId: string,
  command: string,
) {
  const node = context.nodeRegistry.get(nodeId);
  if (!node) {
    return { ok: false as const, message: "terminal node is not connected" };
  }
  if (!node.commands.includes(command)) {
    return { ok: false as const, message: "terminal node command is not available" };
  }
  const allowlist = resolveNodeCommandAllowlist(context.getRuntimeConfig(), {
    ...node,
    approvedCommands: node.commands,
  });
  const allowed = isNodeCommandAllowed({
    command,
    declaredCommands: node.commands,
    allowlist,
  });
  return allowed.ok ? { ok: true as const, node } : { ok: false as const, message: allowed.reason };
}

export function resolveTerminalOpenSpawnPlan(
  launchPlan: TerminalLaunchPlan,
  catalogPlan?: SessionCatalogTerminalPlan,
): TerminalSpawnPlan {
  if (!catalogPlan) {
    return resolveTerminalSpawnPlan(launchPlan);
  }
  if (catalogPlan.kind === "local") {
    return resolveTerminalSpawnPlan({
      ...launchPlan,
      initialCommand: catalogPlan.argv,
      cwdOverride: catalogPlan.cwd,
    });
  }
  return {
    agentId: launchPlan.agentId,
    cwd: catalogPlan.cwd ?? launchPlan.cwd,
    shell: catalogPlan.title ?? catalogPlan.command,
    args: [],
  };
}
