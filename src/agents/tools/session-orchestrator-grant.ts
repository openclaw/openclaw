import { isOwnerOrchestratorSession } from "../../config/sessions/session-entry-provenance.js";
import { captureSessionEntryView } from "../../config/sessions/session-entry-view.js";
import { composeSessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import { operatorRefusalText } from "../../gateway/operator-refusal.js";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import type { CommunicationEndpoint } from "../../sessions/communication-admission.js";
import {
  getSessionControllerEntryForOperation,
  isCurrentSessionControllerOperation,
} from "../../sessions/session-controller.identity.js";
import {
  hasOnlyOwnerInput,
  hasSteeredReplyInput,
} from "../../sessions/session-controller.original-reply.js";
import { findSessionControllerOperationByRunId } from "../../sessions/session-controller.queries.js";
import { getRpcSourceForGateway } from "../../sessions/session-controller.rpc-sources.js";
import { ToolAuthorizationError } from "./common.js";
import type { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import type { SessionsSpawnToolOptions } from "./sessions-spawn-options.js";

export const asUserRefusal = operatorRefusalText(
  "session-owner-required",
  "act as you for this worker request",
);

type WorkerSend = {
  revisionOf?: string;
  source: CommunicationEndpoint;
  target: CommunicationEndpoint;
  caller: ReturnType<typeof getGatewayToolCallerIdentity>;
};

export function captureOrchestratorGrant(
  opts: SessionsSpawnToolOptions,
  gateway: GatewayRequestContext,
  send?: WorkerSend,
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
  const review =
    !source && send?.revisionOf ? captureWorkerReview(opts.requesterTurnRunId, send) : undefined;
  const grant = source?.adapter.createSessionsAsUser ?? review;
  const operatorSource =
    source?.adapter.admittedOperatorAuthority?.source ?? review?.operatorSource;
  if (
    !grant ||
    !operatorSource ||
    (source && (target?.agentId !== agentId || target.sessionKey !== sessionKey))
  ) {
    return undefined;
  }
  const isEligibleInput = () => {
    if (review) {
      return review.isCurrent();
    }
    const claim = source?.input.claim;
    return Boolean(
      claim?.inputs.length === 1 &&
      claim.operation &&
      (send && !send.revisionOf
        ? hasOnlyOwnerInput(claim.operation, grant.profileId)
        : !hasSteeredReplyInput(claim.operation)),
    );
  };
  return {
    agentId,
    isEligibleInput,
    consumeReview: review?.consume,
    workerSource: source?.adapter.createSessionsAsUser?.source,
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
          !isEligibleInput()
        ) {
          throw new ToolAuthorizationError(asUserRefusal);
        }
      }),
  };
}

function captureWorkerReview(runId: string, { source, target, caller, revisionOf }: WorkerSend) {
  const owner = caller?.operatorAuthority;
  if (
    !owner ||
    !source.entry ||
    isIncognitoSessionKey(source.sessionKey) ||
    !isOwnerOrchestratorSession(source.entry, owner.profileId)
  ) {
    return undefined;
  }
  const operation = findSessionControllerOperationByRunId(runId);
  if (!operation || operation.agentId !== source.agentId || operation.key !== source.sessionKey) {
    return undefined;
  }
  const claim = getSessionControllerEntryForOperation(operation).mailbox?.claim;
  const input = claim?.sources[0];
  const event = input?.run.internalEventExecution;
  const review = event?.workerReview;
  const worker = review?.assignment.target;
  if (
    !claim ||
    !input?.sessionPrincipalTurn ||
    !event?.assertCurrent ||
    !review ||
    review.resultId !== revisionOf ||
    review.assignment.profileId !== owner.profileId ||
    !worker ||
    worker.agentId !== target.agentId ||
    worker.sessionKey !== target.sessionKey ||
    !captureSessionEntryView(worker, ["sessionId", "lifecycleRevision"]).matches(target.entry)
  ) {
    return undefined;
  }
  return {
    consume: review.consume,
    profileId: owner.profileId,
    operatorSource: owner.source,
    assertCurrent: event.assertCurrent,
    isCurrent: () =>
      claim.operation === operation &&
      !claim.released &&
      !claim.releaseRequested &&
      claim.inputs.length === 1 &&
      !hasSteeredReplyInput(operation) &&
      isCurrentSessionControllerOperation(operation),
  };
}
