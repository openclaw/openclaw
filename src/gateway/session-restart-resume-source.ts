import type { SessionLifecycleRestartRequester } from "../config/sessions/session-run-lifecycle-projection.js";
import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import { getSessionControllerEntryForOperation } from "../sessions/session-controller.identity.js";
import { findSessionControllerOperationByRunId } from "../sessions/session-controller.queries.js";
import {
  getRpcSource,
  getRpcSourceIdentity,
  getRpcSourceLifecycleGeneration,
} from "../sessions/session-controller.rpc-sources.js";
import type { QueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";

/** Capture the interrupted execution's source, never a later steering participant. */
export function captureSessionRestartOperatorSource(
  operation: ReplyOperation,
): QueuedOperatorRecoverySource | undefined {
  try {
    const requester = operation.personalToolParticipants?.resolve(undefined, {
      allowTurnOwner: () => true,
    });
    if (requester) {
      return captureQueuedOperatorRecoverySource(requester.operatorAuthority);
    }
    const claim = getSessionControllerEntryForOperation(operation).mailbox?.claim;
    const sources =
      claim?.operation === operation && !claim.released && !claim.releaseRequested
        ? claim.sources
        : [];
    return sources.length > 1
      ? { kind: "unavailable" }
      : captureQueuedOperatorRecoverySource(sources[0]?.operatorAuthority);
  } catch {
    // A failed known source cannot fall back to the session principal.
    return { kind: "unavailable" };
  }
}

type CapturedSessionRestartRequester = SessionLifecycleRestartRequester & {
  agentId?: string;
  sessionKey: string;
  storePath?: string;
};

/** Retain exact accepted-work custody before terminal persistence can wait or release it. */
export function captureSessionLifecycleRestartRequester(params: {
  runId: string;
  sessionKey: string;
  agentId?: string;
  sessionId?: string;
  lifecycleGeneration?: string;
}): CapturedSessionRestartRequester | undefined {
  const matches = (identity: {
    agentId?: string;
    sessionKey: string;
    sessionId: string;
    lifecycleGeneration?: string;
  }) =>
    Boolean(identity.sessionId) &&
    identity.sessionKey === params.sessionKey &&
    (!params.agentId || identity.agentId === params.agentId) &&
    (!params.sessionId || identity.sessionId === params.sessionId) &&
    (!params.lifecycleGeneration || identity.lifecycleGeneration === params.lifecycleGeneration);
  const operation = findSessionControllerOperationByRunId(params.runId);
  if (operation) {
    const { target, mailbox } = getSessionControllerEntryForOperation(operation);
    const identity = {
      agentId: operation.agentId,
      sessionKey: operation.key,
      sessionId: operation.sessionId,
      lifecycleGeneration: operation.lifecycleGeneration,
    };
    if (!matches(identity)) {
      return undefined;
    }
    const operatorSource = captureSessionRestartOperatorSource(operation);
    if (operatorSource) {
      const claim = mailbox?.claim;
      return {
        ...identity,
        runId: params.runId,
        storePath: target?.physicalStorePath ?? target?.storeScope,
        sourceInputId:
          claim?.operation === operation &&
          !claim.released &&
          !claim.releaseRequested &&
          claim.inputs.length === 1
            ? claim.inputs[0]?.protocolRunId
            : undefined,
        operatorSource,
      };
    }
  }
  // Detached dispatch can finish its operation before its error writer runs. The registered
  // protocol source still owns that accepted input until its own cleanup settles.
  const source = getRpcSource(params.runId);
  if (!source) {
    return undefined;
  }
  const identity = getRpcSourceIdentity(source);
  if (!matches({ ...identity, lifecycleGeneration: getRpcSourceLifecycleGeneration(source) })) {
    return undefined;
  }
  let operatorSource: QueuedOperatorRecoverySource | undefined;
  try {
    operatorSource = captureQueuedOperatorRecoverySource(
      source.input.source?.operatorAuthority ?? source.adapter.initiatingPersonalOperator,
    );
  } catch {
    operatorSource = { kind: "unavailable" };
  }
  return operatorSource
    ? { ...identity, runId: params.runId, sourceInputId: params.runId, operatorSource }
    : undefined;
}
