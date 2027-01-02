import { isDeepStrictEqual } from "node:util";
import { omitUndefinedFields } from "@openclaw/normalization-core/record-coerce";
import type { InternalFollowupRun } from "../auto-reply/reply/queue/types.js";
import { narrowSessionEventSettings } from "../auto-reply/reply/session-event-policy-inheritance.js";
import { intersectSessionEventToolsAllow } from "../auto-reply/reply/session-event-target.js";
import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import { getSessionControllerEntryForOperation } from "../sessions/session-controller.identity.js";
import { readReplyOperationPermissionCeiling } from "../sessions/session-controller.message-injection.js";
import { captureRunSourcePolicy } from "../sessions/source-policy.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel-constants.js";
import type { QueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import {
  captureChatRunRecoveryStart,
  captureOrdinaryOperatorRecoverySource,
} from "./operator-run-recovery-source.js";

export function captureExecWakeStart(operation: ReplyOperation, runId: string, sessionKey: string) {
  const claim = getSessionControllerEntryForOperation(operation).mailbox?.claim;
  if (claim?.operation !== operation || claim.released || claim.releaseRequested) {
    return undefined;
  }
  const source: InternalFollowupRun | undefined =
    claim.sources.length === 1 ? claim.sources[0] : undefined;
  if (!source || source.originatingChannel !== INTERNAL_MESSAGE_CHANNEL) {
    return undefined;
  }
  const run = source.run;
  if (
    !run.internalEventExecution ||
    run.internalEventExecution.scheduledOrigin ||
    run.inputProvenance?.kind !== "internal_system" ||
    run.inputProvenance.sourceTool !== "exec"
  ) {
    return undefined;
  }
  return captureChatRunRecoveryStart({
    runId,
    sessionKey,
    entry: undefined,
    authority: source.operatorAuthority,
    execWake: true,
    route: source.recoveryRoute,
    permissionCeiling:
      source.controllerInput?.sourceAdapter?.permissionCeiling ?? run.permissionCeiling,
    sourcePolicy: captureSessionRestartSourcePolicy(operation),
  })?.resumeAfterRestart;
}

function captureSessionRestartOperatorSource(
  operation: ReplyOperation | undefined,
): QueuedOperatorRecoverySource | undefined {
  if (!operation) {
    return undefined;
  }
  try {
    // A run started by a restricted session resumes under that session's ceiling.
    const permissionCeiling = readReplyOperationPermissionCeiling(operation, { forRestart: true });
    const capture = (authority: Parameters<typeof captureOrdinaryOperatorRecoverySource>[0]) => {
      const source: QueuedOperatorRecoverySource = captureOrdinaryOperatorRecoverySource(
        authority,
      ) ?? { kind: "unavailable", reason: "no-source" };
      return permissionCeiling ? { ...source, permissionCeiling } : source;
    };
    const requester = operation.personalToolParticipants?.resolve(undefined, {
      allowTurnOwner: () => true,
    });
    if (requester) {
      return capture(requester.operatorAuthority);
    }
    const claim = getSessionControllerEntryForOperation(operation).mailbox?.claim;
    if (claim?.operation !== operation || claim.released || claim.releaseRequested) {
      return { kind: "unavailable", reason: "no-source" };
    }
    const sources = claim.sources;
    return capture(
      sources.length === 1
        ? sources[0]?.operatorAuthority
        : sources.length === 0 && claim.inputs.length === 1
          ? claim.inputs[0]?.sourceAdapter?.admittedOperatorAuthority
          : undefined,
    );
  } catch {
    return { kind: "unavailable", reason: "no-source" };
  }
}

export function captureSessionRestartSourcePolicy(operation: ReplyOperation) {
  try {
    const claim = getSessionControllerEntryForOperation(operation).mailbox?.claim;
    if (claim?.operation !== operation) {
      return undefined;
    }
    const policy = claim.sources.length
      ? claim.sources.map(captureRunSourcePolicy).reduce((left, right) => ({
          toolsAllow: intersectSessionEventToolsAllow(left.toolsAllow, right.toolsAllow),
          settings: narrowSessionEventSettings(left.settings, right.settings),
          sender:
            isDeepStrictEqual(left.sender, right.sender) ||
            (left.sender?.senderId && left.sender.senderId === right.sender?.senderId)
              ? { ...left.sender, ...omitUndefinedFields({ ...right.sender }) }
              : undefined,
        }))
      : undefined;
    const toolsAllow = intersectSessionEventToolsAllow(
      policy?.toolsAllow,
      ...claim.inputs.map((input) => input.sourceAdapter?.toolsAllow),
    );
    return toolsAllow ? { ...policy, toolsAllow } : policy;
  } catch {
    return { toolsAllow: [] };
  }
}

export const captureSessionRestartSource = (operation: ReplyOperation | undefined) =>
  operation && {
    operatorSource: captureSessionRestartOperatorSource(operation),
    sourcePolicy: captureSessionRestartSourcePolicy(operation),
    route: getSessionControllerEntryForOperation(operation).mailbox?.claim?.inputs.every(
      (input) => input.sourceAdapter?.answerInChat,
    )
      ? { channel: INTERNAL_MESSAGE_CHANNEL }
      : undefined,
  };
