import { isKnowledgeScribeScope } from "../agents/knowledge-scribe-scope.js";
import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import { getSessionControllerEntryForOperation } from "../sessions/session-controller.identity.js";
import { getRpcSourceForSignal } from "../sessions/session-controller.rpc-sources.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel-constants.js";
import type { QueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";

/** Capture the interrupted execution's source, never a later steering participant. */
export function captureSessionRestartOperatorSource(
  operation: ReplyOperation | undefined,
): QueuedOperatorRecoverySource | undefined {
  if (!operation) {
    return undefined;
  }
  try {
    const requester = operation.personalToolParticipants?.resolve(undefined, {
      allowTurnOwner: () => true,
    });
    if (requester) {
      return (
        captureQueuedOperatorRecoverySource(requester.operatorAuthority) ?? {
          kind: "unavailable",
          reason: "no-source",
        }
      );
    }
    const claim = getSessionControllerEntryForOperation(operation).mailbox?.claim;
    if (claim?.operation !== operation || claim.released || claim.releaseRequested) {
      return { kind: "unavailable", reason: "no-source" };
    }
    const sources = claim.sources;
    const authority =
      sources.length === 1
        ? sources[0]?.operatorAuthority
        : sources.length === 0 && claim.inputs.length === 1
          ? claim.inputs[0]?.sourceAdapter?.admittedOperatorAuthority
          : undefined;
    return (
      captureQueuedOperatorRecoverySource(authority) ?? {
        kind: "unavailable",
        reason: "no-source",
      }
    );
  } catch {
    return { kind: "unavailable", reason: "no-source" };
  }
}

export function captureRunningLocalChat(
  operation: ReplyOperation | undefined,
  sessionKey: string,
  sessionId: string | undefined,
) {
  if (
    !operation ||
    operation.key !== sessionKey ||
    (sessionId && !operation.hasOwnedSessionId(sessionId))
  ) {
    return undefined;
  }
  const claim = getSessionControllerEntryForOperation(operation).mailbox?.claim;
  if (
    claim?.operation !== operation ||
    claim.released ||
    claim.releaseRequested ||
    claim.inputs.length !== 1 ||
    claim.sources.length > 1
  ) {
    return undefined;
  }
  const input = claim.inputs[0];
  const source = claim.sources[0] ?? input?.source;
  if (!source || source.originatingChannel !== INTERNAL_MESSAGE_CHANNEL) {
    return undefined;
  }
  const { inputProvenance, internalEventExecution, toolBindings } = source.run;
  const direct =
    input?.protocolRunId &&
    getRpcSourceForSignal(input.protocolRunId, input.abortSignal)?.adapter.kind === "chat-send" &&
    (!inputProvenance || inputProvenance.kind === "external_user");
  const restarted =
    internalEventExecution &&
    inputProvenance?.kind === "internal_system" &&
    inputProvenance.sourceTool === "restart";
  if (!direct && !restarted) {
    return undefined;
  }
  const localChat = !toolBindings
    ? {}
    : isKnowledgeScribeScope(toolBindings.knowledge_scribe) &&
        Object.keys(toolBindings).length === 1
      ? { knowledgeScribe: toolBindings.knowledge_scribe }
      : undefined;
  if (!localChat) {
    return undefined;
  }
  const admittedSource = captureSessionRestartOperatorSource(operation);
  return admittedSource?.kind === "gateway" ? { admittedSource, localChat } : undefined;
}
