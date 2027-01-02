import { asSafeIntegerInRange } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeNullableString } from "@openclaw/normalization-core/string-coerce";
import type {
  ChatInputReceipts,
  ChatPendingInputsPage,
  ChatHistoryActivity,
  ChatHistoryDeltaResult as ProtocolChatHistoryDeltaResult,
  ChatHistoryResetResult,
} from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { GatewaySessionRow, GatewaySessionsDefaults } from "../../api/types.ts";
import type { ChatMetadataResult } from "../../lib/chat/chat-metadata-cache.ts";
import {
  isUiSelectedGlobalSessionKey,
  resolveUiSelectedSessionAgentId,
} from "../../lib/sessions/session-key.ts";
import type { ChatHistoryPagination, PendingGap } from "./chat-history-pagination.ts";
import { projectChatSessionStateSnapshot } from "./chat-session-state-snapshot.ts";
import type { ChatHistorySessions, ChatState } from "./chat-state-contract.ts";
import type { ChatHistoryState } from "./chat-transcript-metadata.ts";
import type { ChatHistoryRunObservation } from "./run-lifecycle.ts";
import {
  cacheChatSessionSnapshot,
  readChatSessionSnapshot,
  readChatHistoryCursor,
  setChatHistoryCursor,
  projectChatTranscriptMetadata,
} from "./session-message-cache.ts";
import type { AgentEventPayload } from "./tool-stream-contract.ts";

export type ChatHistoryResult = {
  stateRevision?: ChatHistoryState["stateRevision"];
  activity?: ChatHistoryActivity[];
  pendingInputs?: ChatPendingInputsPage;
  inputReceipts?: ChatInputReceipts;
  deltaCursor?: string;
  windowReset?: boolean;
  messages?: Array<unknown>;
  offset?: number;
  nextOffset?: number;
  olderCursor?: string;
  newerCursor?: string;
  hasMore?: boolean;
  boundedTail?: true;
  totalMessages?: number;
  completeSnapshot?: boolean;
  sessionId?: string;
  thinkingLevel?: string;
  verboseLevel?: string;
  defaults?: GatewaySessionsDefaults;
  sessionInfo?: GatewaySessionRow & { silentReplyRunId?: string };
  sessionInfoSnapshotAt?: number;
  metadata?: Partial<ChatMetadataResult>;
  inFlightRun?: {
    runId: string;
    text?: string;
    textThroughEventSeq?: number;
    textFromMessage?: number | number[];
    startedAt?: number;
    events?: AgentEventPayload[];
    plan?: { steps: Array<{ step: string; status: string }>; explanation?: string };
  };
};

export type ChatHistoryDeltaResult = Omit<
  ProtocolChatHistoryDeltaResult,
  "sessionInfo" | "inFlightRun" | "metadata"
> & {
  sessionInfo?: GatewaySessionRow;
  inFlightRun?: ChatHistoryResult["inFlightRun"];
  metadata?: Partial<ChatMetadataResult>;
};

export type { ChatHistoryResetResult };

export type ChatHistoryResponse =
  | ChatHistoryResult
  | ChatHistoryDeltaResult
  | ChatHistoryResetResult;

export type ChatHistoryObservation = {
  owner: ChatHistorySessions;
  reconcile: ReturnType<ChatHistorySessions["captureReconcile"]>;
  pendingInputRevision?: number;
  run?: ChatHistoryRunObservation;
};

export type ObservedChatHistoryResult = ChatHistoryResult & {
  observation: ChatHistoryObservation;
};

export type ObservedChatHistoryResponse = ChatHistoryResponse & {
  observation: ChatHistoryObservation;
};

export function isHistoryCursor(
  result: ChatHistoryResponse,
): result is ChatHistoryDeltaResult | ChatHistoryResetResult {
  return "kind" in result;
}

export function attachHistoryActivity<Result extends ChatHistoryResponse>(result: Result): Result {
  if (isHistoryCursor(result) && result.kind === "reset") {
    return result;
  }
  if (!result.activity || !result.messages) {
    return result;
  }
  const byId = new Map(result.activity.map((entry) => [entry.messageId, entry.items]));
  const withActivity = (message: unknown) => {
    const record = asOptionalRecord(message);
    const id = record?.messageId ?? asOptionalRecord(record?.["__openclaw"])?.id;
    const activity = typeof id === "string" ? byId.get(id) : undefined;
    return record && activity ? { ...record, activity } : message;
  };
  return {
    ...result,
    messages: result.messages.map((entry) => {
      if (!isHistoryCursor(result)) {
        return withActivity(entry);
      }
      const envelope = asOptionalRecord(entry);
      return envelope ? { ...envelope, message: withActivity(envelope.message) } : entry;
    }),
  };
}

export function resolveChatHistoryPagination(
  result: ChatHistoryResult | undefined,
  totalMessages?: number,
): ChatHistoryPagination {
  const validTotal = asSafeIntegerInRange(result?.totalMessages ?? totalMessages, { min: 0 });
  const nextOffset = asSafeIntegerInRange(result?.nextOffset, { min: 1 });
  const olderCursor = normalizeNullableString(result?.olderCursor);
  if (result?.hasMore === true || olderCursor) {
    return {
      hasMore: true,
      ...(result?.boundedTail === true ? { boundedTail: true as const } : {}),
      ...(olderCursor ? { olderCursor } : {}),
      ...(nextOffset !== undefined ? { nextOffset } : {}),
      ...(validTotal !== undefined ? { totalMessages: validTotal } : {}),
    };
  }
  return {
    hasMore: false,
    ...(validTotal !== undefined ? { totalMessages: validTotal } : {}),
    ...(result?.completeSnapshot === true ? { completeSnapshot: true as const } : {}),
  };
}

export function historySessionId(result: ChatHistoryResult): string | null {
  return (
    normalizeNullableString(result.sessionInfo?.sessionId) ??
    normalizeNullableString(result.sessionId)
  );
}

export const pendingHistoryGaps = new WeakMap<ChatHistoryPagination, PendingGap>();

export function commitCurrentChatHistorySnapshot(
  state: ChatState,
  deltaCursor?: string | null,
  sessionInfo?: GatewaySessionRow,
  historyState?: ChatHistoryState | null,
  continuedFrom?: ChatHistoryPagination,
): void {
  if (deltaCursor !== undefined) {
    setChatHistoryCursor(state, deltaCursor ?? undefined);
  }
  const cachedDeltaCursor = readChatHistoryCursor(state);
  if (!state.chatMessagesBySession || pendingHistoryGaps.has(state.chatHistoryPagination)) {
    return;
  }
  const sessionKey = state.sessionKey;
  const agentId = isUiSelectedGlobalSessionKey(state, sessionKey)
    ? resolveUiSelectedSessionAgentId(state)
    : undefined;
  const previous = readChatSessionSnapshot(state.chatMessagesBySession, state, {
    sessionKey,
    agentId,
  });
  const retained = previous?.sessionId === (state.currentSessionId ?? null) ? previous : undefined;
  cacheChatSessionSnapshot(
    state.chatMessagesBySession,
    state,
    { sessionKey, agentId },
    {
      ...(cachedDeltaCursor !== undefined ? { deltaCursor: cachedDeltaCursor } : {}),
      ...(state.chatDisplayedLeafEntryId !== undefined
        ? { displayedLeafEntryId: state.chatDisplayedLeafEntryId }
        : {}),
      transcriptMetadata: sessionInfo
        ? projectChatTranscriptMetadata(sessionInfo)
        : retained?.transcriptMetadata,
      sessionState: sessionInfo
        ? projectChatSessionStateSnapshot(state, sessionInfo, retained?.sessionState)
        : retained?.sessionState,
      progressCard: retained?.progressCard,
      historyState:
        historyState === undefined
          ? retained?.deltaCursor === cachedDeltaCursor
            ? retained?.historyState
            : undefined
          : (historyState ?? undefined),
      messages: state.chatMessages,
      pagination: state.chatHistoryPagination,
      sessionId: state.currentSessionId ?? null,
    },
    continuedFrom,
  );
}
