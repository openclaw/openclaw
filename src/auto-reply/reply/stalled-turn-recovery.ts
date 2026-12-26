import type { ReplyOperation } from "../../sessions/session-controller.js";
import {
  STALLED_TURN_NOTICE_TEXT,
  STALLED_TURN_SUMMARY,
} from "../../sessions/session-controller.watchdog-error.js";
import { REQUEST_TIMEOUT_USER_TEXT } from "../../shared/provider-run-failure-presentation.js";
import type { FollowupRun } from "./queue/types.js";
import { buildTranscriptFollowupRun } from "./transcript-followup-run.js";

const RATE_LIMITED_TURN_NOTICE_TEXT =
  "⚠️ This turn was stopped while the model provider was rate-limiting requests. Please try again in a few minutes.";

export function resolveStalledTurnErrorText(
  operation: ReplyOperation | undefined,
): string | undefined {
  if (
    operation?.staleExpiryReason !== "no_activity" ||
    operation.recoveryClassification === "execution_deadline"
  ) {
    return undefined;
  }
  if (operation.recoveryClassification === "semantic_stall") {
    const { recovery, semanticDeadlineAtMs, semanticProgressAtMs } = operation.watchdog.snapshot();
    const minutes = (semanticDeadlineAtMs - semanticProgressAtMs) / 60_000;
    if (
      recovery &&
      Number.isInteger(minutes) &&
      Math.floor((recovery.startedAtMs - semanticProgressAtMs) / 60_000) === minutes
    ) {
      return `This run stopped after ${minutes} minutes without progress. Check the chat for completed work before trying again.`;
    }
  }
  return STALLED_TURN_SUMMARY;
}

export function resolveStalledTurnNoticeText(operation: ReplyOperation | undefined): string {
  if (operation?.staleExpiryReason === "rate_limited") {
    return RATE_LIMITED_TURN_NOTICE_TEXT;
  }
  return operation?.recoveryClassification === "execution_deadline"
    ? REQUEST_TIMEOUT_USER_TEXT
    : STALLED_TURN_NOTICE_TEXT;
}

export const STALLED_TURN_GUIDANCE =
  "Your previous turn was interrupted. Continue the user's request from the transcript " +
  "and any newer message. Reconcile pending actions before retrying; do not repeat " +
  "completed work. Finish and verify the remaining work, or explain the blocker.";

export function isReplyOperationStalledBeforeOutput(
  operation: ReplyOperation | undefined,
): boolean {
  return (
    operation?.result?.kind === "failed" &&
    !operation.sourceReplyDelivered &&
    operation.result.code === "run_stalled" &&
    (operation.staleExpiryReason === "no_activity" ||
      operation.staleExpiryReason === "rate_limited" ||
      operation.staleExpiryReason === "stuck_recovery")
  );
}

export function buildStalledTurnRecoveryRun(base: FollowupRun, guidance?: string): FollowupRun {
  return {
    ...buildTranscriptFollowupRun(base, {
      prompt: guidance ?? STALLED_TURN_GUIDANCE,
      sourceTool: "stalled-turn-recovery",
      expiredSkillAuthoringMessage:
        "Skill authoring is unavailable while recovering an interrupted turn. Send a fresh message requesting the change.",
    }),
    summaryLine: "stalled-turn-recovery",
    stalledTurnRecovery: true,
    abortSignal: undefined,
  };
}
