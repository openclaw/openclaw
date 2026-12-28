import { getUserTurnTranscriptAdmissionOwner } from "../../sessions/user-turn-transcript-admission.js";
import type { EmbeddedRunAttemptParams } from "../embedded-agent-runner/run/types.js";
import { completionReactionSource } from "../subagents/announce/subagent-announce-handoff.js";

export function buildHarnessHostRequester(
  attempt: Pick<
    Partial<EmbeddedRunAttemptParams>,
    | "messageChannel"
    | "messageProvider"
    | "agentAccountId"
    | "senderId"
    | "senderIsOwner"
    | "memberRoleIds"
    | "approvalReviewerDeviceId"
  >,
) {
  const channel = attempt.messageChannel ?? attempt.messageProvider;
  return {
    ...(channel ? { channel } : {}),
    ...(attempt.agentAccountId ? { accountId: attempt.agentAccountId } : {}),
    ...(attempt.senderId ? { senderId: attempt.senderId } : {}),
    ...(attempt.senderIsOwner !== undefined ? { senderIsOwner: attempt.senderIsOwner } : {}),
    ...(attempt.memberRoleIds?.length
      ? { roleIds: Object.freeze([...attempt.memberRoleIds]) }
      : {}),
    ...(attempt.approvalReviewerDeviceId ? { deviceId: attempt.approvalReviewerDeviceId } : {}),
  };
}

export function readCurrentUserInputProvenance(
  turn: Pick<Partial<EmbeddedRunAttemptParams>, "trigger" | "userTurnTranscriptRecorder">,
  internalPrompt: boolean | undefined,
) {
  return turn.trigger === "user" && !internalPrompt && turn.userTurnTranscriptRecorder
    ? getUserTurnTranscriptAdmissionOwner(turn.userTurnTranscriptRecorder)?.inputProvenance
    : undefined;
}

export function captureHarnessToolConstructionFacts(attempt: Partial<EmbeddedRunAttemptParams>) {
  return {
    completionReactionSource: completionReactionSource(attempt.trustedInternalHandoff),
    modelFallbacksOverride: attempt.modelFallbacksOverride,
    skipPreparedUserTurnMessage: attempt.skipPreparedUserTurnMessage,
    githubPublicationAvailable: attempt.githubPublicationAvailable,
    sessionProjectMoveEligible: attempt.sessionProjectMoveEligible,
    recordedInputProvenance: attempt.inputProvenance
      ? undefined
      : readCurrentUserInputProvenance(attempt, attempt.skipPreparedUserTurnMessage),
  };
}
