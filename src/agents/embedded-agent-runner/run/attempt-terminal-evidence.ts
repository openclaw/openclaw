import { isRealtimeVoiceAgentConsultInputProvenance } from "../../../talk/agent-consult-tool.js";
import {
  hasAcceptedSessionSpawn,
  hasCompletionMessageSessionSpawn,
} from "../../accepted-session-spawn.js";
import { projectAgentRunAttemptTerminal } from "../../agent-run-terminal-outcome.js";
import { resolveAssistantFailoverFacts } from "../../embedded-agent-helpers/assistant-message-failures.js";
import {
  findMediaGenerationOperation,
  isTerminalMediaGenerationStatus,
} from "../../media-generation-activity.js";
import type { ReplyDeliveryState } from "../../reply-completion.js";
import {
  hasMessagingToolDeliveryEvidence,
  resolveSourceReplyDelivery,
} from "../delivery-evidence.js";
import type { RunEmbeddedAgentParams } from "./params.js";
import type { EmbeddedRunAttemptResult } from "./types.js";

export function resolveCurrentAttemptAssistant(
  attempt: Pick<
    EmbeddedRunAttemptResult,
    "currentAttemptAssistant" | "currentAttemptCompletedAssistant"
  >,
) {
  return attempt.currentAttemptAssistant ?? attempt.currentAttemptCompletedAssistant;
}

type ReplayMetadataAttempt = Pick<
  EmbeddedRunAttemptResult,
  | "toolMetas"
  | "didSendViaMessagingTool"
  | "messagingToolSentTexts"
  | "messagingToolSentMediaUrls"
  | "successfulCronAdds"
> &
  Partial<Pick<EmbeddedRunAttemptResult, "messagingToolSentTargets" | "acceptedSessionSpawns">>;

export function didModelStaySilent(
  attempt: Pick<EmbeddedRunAttemptResult, "terminal" | "currentAttemptAssistant">,
): boolean {
  const answer = attempt.currentAttemptAssistant;
  const failure = resolveAssistantFailoverFacts(answer);
  return (
    projectAgentRunAttemptTerminal(attempt.terminal).idleTimedOut ||
    (answer?.stopReason === "error" &&
      answer.content.length === 0 &&
      failure?.reason === "timeout" &&
      failure.retryAfterMs === undefined &&
      (answer.errorCode === "openclaw.provider_headers_timeout" ||
        /^request timed out\b/i.test(answer.errorMessage ?? "")))
  );
}

export function isCurrentAttemptReplaySafe(
  attempt: Pick<EmbeddedRunAttemptResult, "replayMetadata" | "currentAttemptReplayMetadata">,
): boolean {
  const replayMetadata = attempt.currentAttemptReplayMetadata ?? attempt.replayMetadata;
  return replayMetadata.replaySafe && !replayMetadata.hadPotentialSideEffects;
}

export function buildAttemptReplayMetadata(
  params: ReplayMetadataAttempt,
): EmbeddedRunAttemptResult["replayMetadata"] {
  const hadPotentialSideEffects =
    params.toolMetas.some((entry) => entry.replaySafe !== true || entry.asyncStarted === true) ||
    hasMessagingToolDeliveryEvidence(params) ||
    hasAcceptedSessionSpawn(params.acceptedSessionSpawns) ||
    (params.successfulCronAdds ?? 0) > 0;
  return {
    hadPotentialSideEffects,
    replaySafe: !hadPotentialSideEffects,
  };
}

export type TerminalAttemptState = Pick<
  EmbeddedRunAttemptResult,
  | "clientToolCalls"
  | "yieldDetected"
  | "didSendDeterministicApprovalPrompt"
  | "toolMediaUrls"
  | "toolAudioAsVoice"
  | "toolTrustedLocalMedia"
  | "hasToolMediaBlockReply"
  | "didDeliverSourceReplyViaMessageTool"
  | "messagingToolSourceReplyPayloads"
  | "successfulCronAdds"
> &
  Partial<
    Pick<
      EmbeddedRunAttemptResult,
      | "acceptedSessionSpawns"
      | "didSendViaMessagingTool"
      | "messagingToolSentTexts"
      | "messagingToolSentMediaUrls"
      | "messagingToolSentTargets"
    >
  > & {
    toolMetas?: readonly { asyncStarted?: boolean }[];
  };

export function hasAttemptTerminalState(attempt: TerminalAttemptState): boolean {
  return Boolean(
    attempt.clientToolCalls ||
    attempt.yieldDetected ||
    attempt.didSendDeterministicApprovalPrompt ||
    attempt.toolMediaUrls?.some((url) => url.trim().length > 0) ||
    attempt.toolAudioAsVoice ||
    attempt.toolTrustedLocalMedia ||
    attempt.hasToolMediaBlockReply ||
    attempt.didDeliverSourceReplyViaMessageTool ||
    attempt.messagingToolSourceReplyPayloads?.length ||
    hasMessagingToolDeliveryEvidence(attempt) ||
    hasAcceptedSessionSpawn(attempt.acceptedSessionSpawns) ||
    hasAsyncActivity(attempt.toolMetas) ||
    (attempt.successfulCronAdds ?? 0) > 0,
  );
}

export function hasAsyncActivity(toolMetas?: readonly { asyncStarted?: boolean }[]): boolean {
  return (toolMetas ?? []).some((entry) => entry.asyncStarted === true);
}

type AttemptReplyCustody = "delivered" | "handed_off" | "owed";

export function resolveAttemptReplyCustody(
  attempt: TerminalAttemptState & Parameters<typeof resolveSourceReplyDelivery>[0],
  observedDelivery: ReplyDeliveryState = "missing",
): AttemptReplyCustody {
  if (
    attempt.toolMediaUrls?.some((url) => url.trim().length > 0) ||
    attempt.toolAudioAsVoice ||
    attempt.toolTrustedLocalMedia ||
    attempt.hasToolMediaBlockReply ||
    attempt.messagingToolSourceReplyPayloads?.some(
      (payload) => payload.sourceReplyFinal !== false,
    ) ||
    resolveSourceReplyDelivery(attempt, observedDelivery) !== "missing"
  ) {
    return "delivered";
  }
  if (
    attempt.clientToolCalls ||
    attempt.yieldDetected ||
    attempt.didSendDeterministicApprovalPrompt ||
    hasCompletionMessageSessionSpawn(attempt.acceptedSessionSpawns) ||
    hasAsyncActivity(attempt.toolMetas)
  ) {
    return "handed_off";
  }
  return "owed";
}

export function shouldContinueInteractiveAcceptedSessionSpawns(params: {
  attempt: Pick<
    EmbeddedRunAttemptResult,
    | Exclude<keyof TerminalAttemptState, "hasToolMediaBlockReply">
    | "assistantTexts"
    | "terminal"
    | "sourceReplyDelivered"
    | "preparedTerminalReply"
    | "sourceReplyDeliveryState"
  >;
  run: Pick<
    RunEmbeddedAgentParams,
    "currentInboundEventKind" | "inputProvenance" | "replyOperation" | "silentExpected"
  >;
}): boolean {
  const { attempt, run } = params;
  const delegatedToMediaRun =
    resolveSourceReplyDelivery(attempt) === "missing" &&
    attempt.toolMetas.some((entry) => {
      const runId = entry.asyncStarted === true ? entry.asyncTaskRunId?.trim() : undefined;
      const operation = runId ? findMediaGenerationOperation(runId) : undefined;
      return operation !== undefined && !isTerminalMediaGenerationStatus(operation.status);
    });
  if (
    !(hasCompletionMessageSessionSpawn(attempt.acceptedSessionSpawns) || delegatedToMediaRun) ||
    attempt.terminal.kind !== "ok" ||
    attempt.yieldDetected === true ||
    (run.replyOperation?.turnKind !== "visible" &&
      run.replyOperation?.turnKind !== "queued_followup") ||
    run.currentInboundEventKind === "room_event" ||
    run.silentExpected === true ||
    (run.inputProvenance?.kind !== undefined &&
      run.inputProvenance.kind !== "external_user" &&
      !isRealtimeVoiceAgentConsultInputProvenance(run.inputProvenance))
  ) {
    return false;
  }
  if (attempt.preparedTerminalReply?.terminalReply.disposition === "visible") {
    return false;
  }
  return !hasAttemptTerminalState({
    ...attempt,
    acceptedSessionSpawns: [],
    ...(delegatedToMediaRun
      ? {
          toolMetas: [],
          didSendViaMessagingTool: false,
          didDeliverSourceReplyViaMessageTool: false,
          messagingToolSentTexts: [],
          messagingToolSentMediaUrls: [],
          messagingToolSentTargets: [],
          messagingToolSourceReplyPayloads: [],
        }
      : {}),
  });
}
