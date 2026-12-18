import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { NODE_AGENT_CLI_CLAUDE_RUN_COMMAND } from "../../infra/node-commands.js";
import { resolveGatewayOperatorRoleActor } from "../operator-role-policy.js";
import { ADMIN_SCOPE, PAIRING_SCOPE, hasGatewayAdminScope } from "../operator-scopes.js";
import type { GatewayClient, RespondFn } from "./shared-types.js";

export const nodeInvokePolicy = {
  wakeThrottleMs: 15_000,
  wakeNudgeThrottleMs: 10 * 60_000,
  pendingActionTtlMs: 10 * 60_000,
  pendingActionMaxPerNode: 64,
  canReadPendingNodePairing(client: GatewayClient | null): boolean {
    const scopes = client?.connect.scopes ?? [];
    return scopes.includes(ADMIN_SCOPE) || scopes.includes(PAIRING_SCOPE);
  },
  rejectClaudeAgentRun(command: string, respond: RespondFn): boolean {
    if (command !== NODE_AGENT_CLI_CLAUDE_RUN_COMMAND) {
      return false;
    }
    respond(
      false,
      undefined,
      errorShape(
        ErrorCodes.INVALID_REQUEST,
        "node.invoke does not allow Claude agent runs; use sessions.catalog.continue",
        { details: { command } },
      ),
    );
    return true;
  },
};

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
