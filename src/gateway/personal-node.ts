import type { PairedDevice } from "../infra/device-pairing.js";
import {
  NODE_AGENT_CLI_CLAUDE_RUN_COMMAND,
  NODE_MCP_TOOLS_CALL_COMMAND,
  isPrivateNodeInvokeCommand,
} from "../infra/node-commands.js";
import { resolveNodePairApprovalScopes } from "../infra/node-pairing-authz.js";
import { resolveGatewayOperatorRoleActor } from "./operator-role-policy.js";
import { hasGatewayAdminScope } from "./operator-scopes.js";
import type { GatewayClient } from "./server-methods/client-types.js";

export function personalNodeOwnerProfileId(
  device: PairedDevice | null | undefined,
): string | undefined {
  return device?.tokens?.node?.personalOwnerProfileId;
}

export function canAccessPersonalNode(
  ownerProfileId: string | undefined,
  client: GatewayClient | null,
): boolean {
  if (!ownerProfileId || hasGatewayAdminScope(client)) {
    return true;
  }
  const actor = resolveGatewayOperatorRoleActor(client);
  return actor?.kind === "operator" && actor.profileId === ownerProfileId;
}

export function isPersonalNodeCommand(command: string): boolean {
  return (
    command !== NODE_AGENT_CLI_CLAUDE_RUN_COMMAND &&
    command !== NODE_MCP_TOOLS_CALL_COMMAND &&
    !isPrivateNodeInvokeCommand(command) &&
    !resolveNodePairApprovalScopes([command]).includes("operator.admin")
  );
}

export function isPersonalNodeMethod(method: string): boolean {
  return [
    "node.event",
    "node.invoke.result",
    "node.invoke.progress",
    "node.pending.pull",
    "node.pending.ack",
    "node.pending.drain",
  ].includes(method);
}
