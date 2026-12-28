import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { operatorRefusalText } from "../../gateway/operator-refusal.js";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import { isDeliverableMessageChannel } from "../../utils/message-channel.js";
import { ToolAuthorizationError } from "./common.js";
import {
  getGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "./gateway-caller-context.js";
import { getInProcessGatewayToolContext } from "./in-process-gateway.js";

export const asUserRefusal = operatorRefusalText(
  "session-owner-required",
  "act as you for this worker request",
);

export async function withOrchestratorOwner<T>(
  source: { agentId?: string; sessionId?: string; signal?: AbortSignal },
  run: () => Promise<T>,
): Promise<T> {
  const caller = getGatewayToolCallerIdentity();
  const gateway = getInProcessGatewayToolContext();
  if (
    !caller?.operationalRunInstance ||
    !gateway ||
    !source.agentId ||
    !source.sessionId ||
    caller.agentId !== source.agentId ||
    !gateway.isSessionOrchestrator?.(source.agentId) ||
    caller.operatorAuthority ||
    isDeliverableMessageChannel(caller.requesterOrigin?.messageProvider ?? "")
  ) {
    return await run();
  }
  const { prepareSessionSystemTurnAuthority } =
    await import("../../gateway/session-sharing-authorization-async.js");
  const principal = await prepareSessionSystemTurnAuthority({
    context: gateway,
    agentId: caller.agentId,
    sessionKey: caller.sessionKey,
    sessionId: source.sessionId,
    assertCurrent: () => source.signal?.throwIfAborted(),
  });
  if (!principal) {
    return await run();
  }
  try {
    return await withGatewayToolCallerIdentity(
      { ...caller, operatorAuthority: principal.authority },
      run,
    );
  } finally {
    principal.release();
  }
}

export function captureOrchestratorGrant(
  source: { agentId: string; sessionKey: string; sandboxed?: boolean; assertActive?: () => void },
  gateway: GatewayRequestContext,
) {
  const { agentId } = source;
  const caller = getGatewayToolCallerIdentity();
  const authority = caller?.operatorAuthority;
  if (
    source.sandboxed ||
    !caller?.operationalRunInstance ||
    caller.agentId !== agentId ||
    caller.sessionKey !== source.sessionKey ||
    caller.personalToolUser !== undefined ||
    !authority?.grant.owner ||
    authority.participationCeiling ||
    !gateway.isSessionOrchestrator?.(agentId)
  ) {
    return undefined;
  }
  return {
    profileId: authority.profileId,
    commitGuard: (signal?: AbortSignal) =>
      composeSessionSourceAssertion([source.assertActive], (check) => {
        signal?.throwIfAborted();
        authority.signal?.throwIfAborted();
        check();
        if (
          gateway.resolveGatewayContext?.() !== gateway ||
          !gateway.isSessionOrchestrator?.(agentId)
        ) {
          throw new ToolAuthorizationError(asUserRefusal);
        }
      }),
  };
}
