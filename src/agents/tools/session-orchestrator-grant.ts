import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { operatorRefusalText } from "../../gateway/operator-refusal.js";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import { hasSteeredReplyInput } from "../../sessions/session-controller.original-reply.js";
import { getRpcSourceForGateway } from "../../sessions/session-controller.rpc-sources.js";
import { ToolAuthorizationError } from "./common.js";
import type { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import type { SessionsSpawnToolOptions } from "./sessions-spawn-options.js";

export const asUserRefusal = operatorRefusalText(
  "session-owner-required",
  "start a session as you",
);

export function captureOrchestratorGrant(
  opts: SessionsSpawnToolOptions,
  gateway: GatewayRequestContext,
) {
  const agentId = opts.requesterAgentIdOverride;
  const sessionKey = opts.agentSessionKey;
  if (
    !agentId ||
    !sessionKey ||
    !opts.requesterTurnRunId ||
    !opts.expectedParentSessionId ||
    opts.sandboxed ||
    opts.requesterIsSubagent
  ) {
    return undefined;
  }
  const source = getRpcSourceForGateway(opts.requesterTurnRunId, gateway.resolveGatewayContext);
  const target = source?.input.target;
  const grant = source?.adapter.createSessionsAsUser;
  const operatorSource = source?.adapter.admittedOperatorAuthority?.source;
  if (
    !source ||
    !grant ||
    !operatorSource ||
    target?.agentId !== agentId ||
    target.sessionKey !== sessionKey
  ) {
    return undefined;
  }
  const isOriginalInput = () => {
    const claim = source.input.claim;
    return Boolean(
      claim?.inputs.length === 1 && claim.operation && !hasSteeredReplyInput(claim.operation),
    );
  };
  return {
    agentId,
    isOriginalInput,
    profileId: grant.profileId,
    matchesCaller: (caller: ReturnType<typeof getGatewayToolCallerIdentity>) =>
      caller?.agentId === agentId &&
      caller.sessionKey === sessionKey &&
      caller.operatorAuthority?.grant.owner &&
      caller.operatorAuthority.source === operatorSource &&
      caller.operatorAuthority.profileId === grant.profileId &&
      !caller.operatorAuthority.participationCeiling &&
      caller.personalToolUser === undefined,
    commitGuard: (runId: string, signal?: AbortSignal) =>
      composeSessionSourceAssertion([grant.assertCurrent, opts.assertActive], (check) => {
        signal?.throwIfAborted();
        opts.signal?.throwIfAborted();
        check();
        if (
          gateway.resolveGatewayContext?.() !== gateway ||
          !gateway.isSessionOrchestrator?.(agentId) ||
          getRpcSourceForGateway(runId, gateway.resolveGatewayContext, target) !== source ||
          !isOriginalInput()
        ) {
          throw new ToolAuthorizationError(asUserRefusal);
        }
      }),
  };
}
