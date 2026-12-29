import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { TranscriptDisplayPosition } from "../chat/transcript-display-position.js";
import type { PendingTurnBoundary } from "../config/sessions/session-history-types.js";
import { readSessionTranscriptRunId } from "../sessions/transcript-events.js";
import { isOpenClawDeliveryMirrorAssistantMessage } from "../shared/transcript-only-openclaw-assistant.js";
import { isPendingAssistantError } from "./chat-display-projection.core.js";
import {
  createCurrentUserProfileMessageProjector,
  projectChatDisplayMessage,
  projectChatDisplayMessagesWithState,
} from "./chat-display-projection.js";
import { readChatHistoryReplyMessageId } from "./chat-history-reply-messages.js";
import { isSilentChatTurnEnd } from "./chat-turn-visibility.js";
import { resolveCurrentUserProfileDisplay } from "./current-user-profile-display.js";
import {
  attachOpenClawTranscriptMeta,
  readTranscriptMessageIdempotencyKey,
} from "./session-transcript-entry-message.js";
import type { SubagentCoordinationDisplayResolver } from "./session-transcript-read.types.js";

export type SessionMessageProjectionState = {
  assistantErrorPending: boolean;
  turnBoundaryPending: PendingTurnBoundary;
};

function readTranscriptMessageSenderIsOwner(message: unknown): boolean | undefined {
  const openclaw = asOptionalRecord(asOptionalRecord(message)?.["__openclaw"]);
  const value = openclaw?.senderIsOwner;
  return typeof value === "boolean" ? value : undefined;
}

export function projectSessionMessagePayload(params: {
  agentId?: string;
  historyDelta?: boolean;
  omitSessionSnapshot?: boolean;
  includePluginSteering?: boolean;
  maxChars?: number;
  toolResultMaxChars?: number;
  message: unknown;
  messageId?: string;
  messageSeq?: number;
  transcriptPosition?: TranscriptDisplayPosition;
  projectionState?: SessionMessageProjectionState;
  projectCurrentUserProfile?: (message: Record<string, unknown>) => Record<string, unknown>;
  resolveCronJobName?: (jobId: string) => string | undefined;
  runId?: string;
  sessionKey: string;
  sessionSnapshot?: Record<string, unknown>;
  subagentCoordination?: SubagentCoordinationDisplayResolver;
}): {
  payload?: Record<string, unknown>;
  projectionState: SessionMessageProjectionState;
  requiresHistoryReset?: true;
  deferredAssistantError?: true;
} {
  const idempotencyKey = readTranscriptMessageIdempotencyKey(params.message);
  const senderIsOwner = readTranscriptMessageSenderIsOwner(params.message);
  const messageRunId = readSessionTranscriptRunId(params.message) ?? params.runId;
  const rawMessage = attachOpenClawTranscriptMeta(params.message, {
    ...(messageRunId ? { runId: messageRunId } : {}),
    transcriptPosition: params.transcriptPosition,
    ...(params.messageId ? { id: params.messageId } : {}),
    ...(idempotencyKey ? { idempotencyKey } : {}),
    ...(params.messageSeq !== undefined ? { seq: params.messageSeq } : {}),
  });
  const historyProjection = params.historyDelta
    ? projectChatDisplayMessagesWithState([rawMessage], {
        ...params.projectionState,
        includePluginSteering: params.includePluginSteering,
        subagentCoordination: params.subagentCoordination,
        resolveCronJobName: params.resolveCronJobName,
        includeCommentaryFallbacks: true,
        maxChars: params.maxChars,
        toolResultMaxChars: params.toolResultMaxChars,
        activity: false,
      })
    : undefined;
  if (
    (historyProjection && historyProjection.messages.length > 1) ||
    historyProjection?.messages.some(
      (message) => asOptionalRecord(message.openclawStreamFallback)?.source === "segment",
    )
  ) {
    return {
      projectionState: {
        assistantErrorPending: historyProjection.assistantErrorPending,
        turnBoundaryPending: historyProjection.turnBoundaryPending,
      },
      requiresHistoryReset: true,
    };
  }
  const projected =
    historyProjection && !historyProjection.commentaryFallbacksObserved
      ? historyProjection
      : params.projectionState
        ? projectChatDisplayMessagesWithState([rawMessage], {
            assistantErrorPending: params.projectionState.assistantErrorPending,
            turnBoundaryPending: params.projectionState.turnBoundaryPending,
            activity: false,
            includePluginSteering: params.includePluginSteering,
            maxChars: params.maxChars,
            toolResultMaxChars: params.toolResultMaxChars,
            subagentCoordination: params.subagentCoordination,
            resolveCronJobName: params.resolveCronJobName,
          })
        : {
            messages: [
              projectChatDisplayMessage(rawMessage, {
                includePluginSteering: params.includePluginSteering,
                subagentCoordination: params.subagentCoordination,
                resolveCronJobName: params.resolveCronJobName,
              }),
            ],
            assistantErrorPending: isPendingAssistantError(rawMessage),
            turnBoundaryPending: false,
          };
  const projectionState = {
    assistantErrorPending: projected.assistantErrorPending,
    turnBoundaryPending: projected.turnBoundaryPending,
  };
  // A silent end changes how earlier rows of its turn show, even if its own row stays.
  if (isSilentChatTurnEnd(rawMessage)) {
    return { projectionState, requiresHistoryReset: true };
  }
  const message = projected.messages[0];
  if (!message) {
    return {
      projectionState,
      ...(isPendingAssistantError(rawMessage) ? { deferredAssistantError: true as const } : {}),
    };
  }
  if (
    readChatHistoryReplyMessageId(message) ||
    (messageRunId &&
      isOpenClawDeliveryMirrorAssistantMessage(rawMessage) &&
      (params.sessionSnapshot?.hasActiveRun !== true ||
        asOptionalRecord(message.openclawDeliveryMirror)?.final !== false))
  ) {
    return { projectionState, requiresHistoryReset: true };
  }
  const projectCurrentUserProfile =
    params.projectCurrentUserProfile ??
    createCurrentUserProfileMessageProjector(resolveCurrentUserProfileDisplay);
  const projectedMessage = projectCurrentUserProfile(message);
  params.subagentCoordination?.assertCurrent?.();
  return {
    payload: {
      sessionKey: params.sessionKey,
      ...(senderIsOwner === undefined ? {} : { senderIsOwner }),
      ...(params.agentId ? { agentId: params.agentId } : {}),
      message: projectedMessage,
      ...(params.messageId ? { messageId: params.messageId } : {}),
      ...(params.messageSeq !== undefined ? { messageSeq: params.messageSeq } : {}),
      ...(params.omitSessionSnapshot ? {} : params.sessionSnapshot),
      ...(params.runId ? { runId: params.runId } : {}),
    },
    projectionState,
  };
}
