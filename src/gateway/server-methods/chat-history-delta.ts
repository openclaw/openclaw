import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { composeTranscriptDisplay } from "../../chat/transcript-display-position.js";
import type { SessionTranscriptReadScope } from "../../config/sessions/session-accessor.js";
import { captureSessionActorTranscriptRead } from "../../config/sessions/session-actor-transcript-read.js";
import {
  parseRawTranscriptCursor,
  withRawTranscriptPreviewPending,
} from "../../config/sessions/session-transcript-raw-cursor.js";
import { projectAgentHistoryActivity } from "../../infra/agent-activity-events.js";
import type { ChatHistoryResetReason } from "../../infra/diagnostic-rpc-types.js";
import { jsonUtf8BytesOrInfinity } from "../../infra/json-utf8-bytes.js";
import { isIncognitoSessionKey } from "../../shared/incognito-session-key.js";
import { isOpenClawDeliveryMirrorAssistantMessage } from "../../shared/transcript-only-openclaw-assistant.js";
import { isChatCanvasPreviewPending } from "../chat-display-projection.canvas.js";
import { prepareForwardedMessageCronJobNameResolver } from "../chat-display-projection.cron.js";
import {
  createCurrentUserProfileMessageProjector,
  isAssistantTtsSupplementMessage,
} from "../chat-display-projection.js";
import {
  chatHistoryActivityBytes,
  createChatHistoryActivityProjection,
  createChatHistoryDeltaByteCounter,
} from "../chat-history-budget.js";
import { createChatHistoryReset } from "../chat-history-diagnostics.js";
import { resolveCurrentUserProfileDisplay } from "../current-user-profile-display.js";
import {
  createPreparedSessionHistorySubagentProjection,
  isAppendOnlySessionHistoryDelta,
} from "../session-history-delta-visibility.js";
import { projectTranscriptEntryMessage } from "../session-transcript-entry-message.js";
import { createSessionActorTranscriptReader } from "../session-transcript-memory-reader.js";
import {
  projectSessionMessagePayload,
  type SessionMessageProjectionState,
} from "../session-transcript-message.js";
import type {
  SessionTranscriptDisplayDeltaResult,
  SubagentCoordinationDisplayResolver,
} from "../session-transcript-read.types.js";
import type { ChatHistoryMessageProjector } from "./chat-history-pages.js";

const CHAT_HISTORY_DELTA_MAX_EVENTS = 200;
const CHAT_HISTORY_DELTA_MAX_BYTES = 1_000_000;

type ChatHistoryDeltaParams = {
  agentId: string;
  cursor: string;
  maxBytes?: number;
  maxChars?: number;
  toolResultMaxChars?: number;
  includePluginSteering?: boolean;
  omitSessionSnapshot?: boolean;
  scope: SessionTranscriptReadScope;
  sessionKey: string;
  sessionSnapshot: Record<string, unknown>;
};

function chatHistoryDeltaLimits(params: ChatHistoryDeltaParams) {
  return {
    cursor: params.cursor,
    maxBytes: Math.min(params.maxBytes ?? Infinity, CHAT_HISTORY_DELTA_MAX_BYTES),
    maxEvents: CHAT_HISTORY_DELTA_MAX_EVENTS,
  };
}

export async function readChatHistoryDelta(
  params: ChatHistoryDeltaParams & { incognito?: boolean },
  signal?: AbortSignal,
  displayProjector?: ChatHistoryMessageProjector,
) {
  signal?.throwIfAborted();
  const memory = captureSessionActorTranscriptRead(params.scope, signal);
  if (memory) {
    if (memory.missing) {
      return createChatHistoryReset("missing-transcript");
    }
    const delta = await memory.read("session.history.delta", {
      options: chatHistoryDeltaLimits(params),
    });
    const readers = createSessionActorTranscriptReader(memory);
    if (delta.kind === "page") {
      await readers.prepareVisibility(
        delta.events.flatMap((row) =>
          row.messageSeq === undefined
            ? []
            : [projectTranscriptEntryMessage(row.event, row.messageSeq, row.displayPosition)],
        ),
      );
    }
    const result = await projectChatHistoryDelta(
      params,
      delta,
      readers.subagentCoordination,
      displayProjector,
    );
    signal?.throwIfAborted();
    memory.assertCurrent();
    return result;
  }
  if (params.incognito || isIncognitoSessionKey(params.sessionKey)) {
    return createChatHistoryReset("missing-transcript");
  }
  const target: SessionTranscriptReadScope = {
    ...params.scope,
    sessionEntry: params.scope.sessionEntry
      ? { sessionId: params.scope.sessionEntry.sessionId }
      : undefined,
  };
  const { readSessionHistoryPageInWorker } =
    await import("../../config/sessions/session-history-worker-runtime.js");
  const result = await readSessionHistoryPageInWorker(
    {
      kind: "delta",
      params: {
        target,
        limits: chatHistoryDeltaLimits(params),
      },
    },
    signal,
  );
  return projectChatHistoryDelta(
    params,
    result.delta,
    createPreparedSessionHistorySubagentProjection(
      result.subagentCoordination,
      result.assertCurrent,
    ),
    displayProjector,
  );
}

function rawResetReason(result: SessionTranscriptDisplayDeltaResult): ChatHistoryResetReason {
  if (result.kind === "missing") {
    return "missing-transcript";
  }
  if (result.kind === "reset") {
    return result.reason === "generation_mismatch" ? "transcript-edit" : "invalid-cursor";
  }
  return result.hasMore ? "too-large" : "history-marker";
}

async function projectChatHistoryDelta(
  params: ChatHistoryDeltaParams,
  result: SessionTranscriptDisplayDeltaResult,
  subagentCoordination: SubagentCoordinationDisplayResolver,
  displayProjector?: ChatHistoryMessageProjector,
) {
  const maxBytes = Math.min(params.maxBytes ?? Infinity, CHAT_HISTORY_DELTA_MAX_BYTES);
  subagentCoordination.assertCurrent?.();
  if (!isAppendOnlySessionHistoryDelta(result)) {
    return createChatHistoryReset(rawResetReason(result));
  }
  const entryMessages = result.events.map((row) =>
    row.messageSeq === undefined
      ? undefined
      : projectTranscriptEntryMessage(row.event, row.messageSeq, row.displayPosition),
  );
  const displayed = displayProjector
    ? await displayProjector.project(entryMessages)
    : entryMessages;
  subagentCoordination.assertCurrent?.();
  const resolveCronJobName = await prepareForwardedMessageCronJobNameResolver(entryMessages);
  subagentCoordination.assertCurrent?.();
  let projectionState: SessionMessageProjectionState = {
    assistantErrorPending: false,
    turnBoundaryPending: false,
  };
  const projectCurrentUserProfile = createCurrentUserProfileMessageProjector(
    resolveCurrentUserProfileDisplay,
  );
  const messages: Record<string, unknown>[] = [];
  const activityMessages: Array<{ messageId: string; message: unknown }> = [];
  let messagesBytes = 2;
  let previewPending = parseRawTranscriptCursor(params.cursor)?.previewPending === true;
  const envelopeBytes =
    result.events.length > 1 && !params.omitSessionSnapshot
      ? createChatHistoryDeltaByteCounter(params.sessionSnapshot)
      : undefined;
  for (const [index, row] of result.events.entries()) {
    if (row.messageSeq === undefined) {
      continue;
    }
    const entryMessage = asOptionalRecord(displayed[index]);
    if (!entryMessage) {
      continue;
    }
    const previewWasPending = previewPending;
    previewPending = isChatCanvasPreviewPending([entryMessage], previewPending);
    if (previewWasPending && !previewPending) {
      return createChatHistoryReset("display-refresh");
    }
    if (
      isOpenClawDeliveryMirrorAssistantMessage(entryMessage) &&
      asOptionalRecord(asOptionalRecord(entryMessage)?.openclawDeliveryMirror)?.kind ===
        "channel-final"
    ) {
      return createChatHistoryReset("display-refresh");
    }
    if (isAssistantTtsSupplementMessage(entryMessage)) {
      return createChatHistoryReset("display-refresh");
    }
    const messageId = asOptionalRecord(row.event)?.id;
    const projected = projectSessionMessagePayload({
      agentId: params.agentId,
      historyDelta: true,
      omitSessionSnapshot: params.omitSessionSnapshot,
      includePluginSteering: params.includePluginSteering,
      maxChars: params.maxChars,
      toolResultMaxChars: params.toolResultMaxChars,
      message: entryMessage,
      ...(typeof messageId === "string" && messageId ? { messageId } : {}),
      messageSeq: row.messageSeq,
      transcriptPosition: row.displayPosition,
      projectionState,
      projectCurrentUserProfile,
      subagentCoordination,
      resolveCronJobName,
      sessionKey: params.sessionKey,
      sessionSnapshot: params.sessionSnapshot,
    });
    if (projected.requiresHistoryReset) {
      return createChatHistoryReset("display-refresh");
    }
    projectionState = projected.projectionState;
    if (projectionState.assistantErrorPending) {
      return createChatHistoryReset("pending-error");
    }
    if (projected.payload) {
      messagesBytes +=
        (envelopeBytes
          ? envelopeBytes(projected.payload)
          : jsonUtf8BytesOrInfinity(projected.payload)) + (messages.length > 0 ? 1 : 0);
      if (messagesBytes > maxBytes) {
        return createChatHistoryReset("too-large");
      }
      messages.push(projected.payload);
      if (typeof messageId === "string") {
        activityMessages.push({ messageId, message: entryMessage });
      }
    }
  }
  subagentCoordination.assertCurrent?.();
  const activity = [
    ...createChatHistoryActivityProjection(
      messages.map((envelope) => envelope.message),
      projectAgentHistoryActivity(activityMessages),
    ).values(),
  ];
  const activityBytes = chatHistoryActivityBytes(activity);
  if (messagesBytes + activityBytes > maxBytes) {
    return createChatHistoryReset("too-large");
  }
  return {
    activeLeafEntryId: result.activeLeafEntryId,
    deltaCursor: withRawTranscriptPreviewPending(result.cursor, previewPending),
    kind: "delta" as const,
    activity,
    messages: composeTranscriptDisplay(messages, (envelope) => envelope.message),
    messagesBytes,
    activityBytes,
  };
}
