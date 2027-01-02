import { getUserTurnTranscriptAdmissionOwner } from "../../sessions/user-turn-transcript-admission.js";
import type { EmbeddedRunAttemptParams } from "../embedded-agent-runner/run/types.js";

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

export function buildHarnessToolHookSource(
  attempt: Parameters<typeof buildHarnessHostRequester>[0] &
    Pick<
      Partial<EmbeddedRunAttemptParams>,
      "currentMessagingTarget" | "currentChannelId" | "currentThreadTs"
    >,
  participationLimited: boolean,
) {
  const approvalReviewerDeviceId = participationLimited
    ? undefined
    : attempt.approvalReviewerDeviceId;
  const requester = buildHarnessHostRequester(
    participationLimited ? { ...attempt, approvalReviewerDeviceId } : attempt,
  );
  const turnSourceTo = attempt.currentMessagingTarget ?? attempt.currentChannelId;
  return {
    approvalReviewerDeviceId,
    ...(Object.keys(requester).length > 0 ? { requester } : {}),
    ...(requester.channel ? { turnSourceChannel: requester.channel } : {}),
    ...(turnSourceTo ? { turnSourceTo } : {}),
    ...(attempt.agentAccountId ? { turnSourceAccountId: attempt.agentAccountId } : {}),
    ...(attempt.currentThreadTs ? { turnSourceThreadId: attempt.currentThreadTs } : {}),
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
  const scheduledRun =
    attempt.bootstrapContextRunKind === "cron" ||
    attempt.admittedRunContext?.admissionSource !== undefined ||
    attempt.scheduledRuntimeAuthority !== undefined ||
    attempt.scheduledToolPolicy !== undefined
      ? true
      : undefined;
  return {
    modelFallbacksOverride: attempt.modelFallbacksOverride,
    skipPreparedUserTurnMessage: attempt.skipPreparedUserTurnMessage,
    githubPublicationAvailable: attempt.githubPublicationAvailable,
    sessionProjectMoveEligible: attempt.sessionProjectMoveEligible,
    runTrigger: attempt.trigger,
    scheduledRun,
    recordedInputProvenance: attempt.inputProvenance
      ? undefined
      : readCurrentUserInputProvenance(attempt, attempt.skipPreparedUserTurnMessage),
  };
}
