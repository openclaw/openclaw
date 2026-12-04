import { getUserTurnTranscriptAdmissionOwner } from "../../sessions/user-turn-transcript-admission.js";
import type { EmbeddedRunAttemptParams } from "../embedded-agent-runner/run/types.js";

/** Requester facts a harness host forwards to tool hooks, frozen from the admitted attempt. */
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

/** Only the current user prompt can borrow its producer's original recording. */
export function readCurrentUserInputProvenance(
  turn: Pick<Partial<EmbeddedRunAttemptParams>, "trigger" | "userTurnTranscriptRecorder">,
  internalPrompt: boolean | undefined,
) {
  return turn.trigger === "user" && !internalPrompt && turn.userTurnTranscriptRecorder
    ? getUserTurnTranscriptAdmissionOwner(turn.userTurnTranscriptRecorder)?.inputProvenance
    : undefined;
}

/** Host facts for constructing tools; the recorded input origin is metadata, not tool policy. */
export function captureHarnessToolConstructionFacts(attempt: Partial<EmbeddedRunAttemptParams>) {
  return {
    githubPublicationAvailable: attempt.githubPublicationAvailable,
    sessionMcpServers: attempt.toolOverrides?.mcpServers && { ...attempt.toolOverrides.mcpServers },
    sessionProjectMoveEligible: attempt.sessionProjectMoveEligible,
    recordedInputProvenance: attempt.inputProvenance
      ? undefined
      : readCurrentUserInputProvenance(attempt, attempt.skipPreparedUserTurnMessage),
  };
}
