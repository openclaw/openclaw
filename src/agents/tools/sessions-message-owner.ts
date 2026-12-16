import { hasSteeredReplyInput } from "../../sessions/session-controller.original-reply.js";
import { getRpcSourceForGateway } from "../../sessions/session-controller.rpc-sources.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";

export function resolveWorkerMessageOwner(
  agentId: string,
  sessionKey: string,
  sandboxed: boolean | undefined,
): string | undefined {
  const caller = getGatewayToolCallerIdentity();
  if (
    sandboxed ||
    !caller?.operationalRunInstance ||
    caller.agentId !== agentId ||
    caller.sessionKey !== sessionKey ||
    caller.personalToolUser !== undefined ||
    !caller.operatorAuthority ||
    !caller.gatewayContextResolver?.()?.isSessionOrchestrator?.(agentId)
  ) {
    return undefined;
  }
  const source = getRpcSourceForGateway(
    caller.operationalRunInstance.runId,
    caller.gatewayContextResolver,
  );
  const owner = source?.adapter.workerMessageOwner;
  const claim = source?.input.claim;
  if (
    !owner ||
    source?.input.target?.agentId !== agentId ||
    source.input.target.sessionKey !== sessionKey ||
    source.adapter.admittedOperatorAuthority?.source !== caller.operatorAuthority.source ||
    owner.profileId !== caller.operatorAuthority.profileId ||
    claim?.inputs.length !== 1 ||
    !claim.operation ||
    hasSteeredReplyInput(claim.operation)
  ) {
    return undefined;
  }
  owner.assertCurrent();
  return owner.profileId;
}
