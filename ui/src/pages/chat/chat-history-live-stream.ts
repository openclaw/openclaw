import type { SessionProjectionRun } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { extractText } from "../../lib/chat/message-extract.ts";
import { isHiddenAssistantStreamText } from "../../lib/chat/message-visibility.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import { resolveStoredUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import { hasTerminalRunOutcome } from "./chat-assistant-reply.ts";
import type { ChatHistoryResult, ObservedChatHistoryResult } from "./chat-history-snapshot.ts";
import {
  historyStreamVisibility,
  materializeVisibleAssistantStreamMessages,
  type readRunProjections,
} from "./chat-history-stream.ts";
import { isContextCompactionMessage } from "./chat-progress.ts";
import { retainReconnectReply } from "./chat-reconnect-reply.ts";
import { isChatRunRecoveryStatus, reconcileChatRunStartup } from "./chat-run-startup.ts";
import type { ChatHistoryHost, ChatState } from "./chat-state-contract.ts";
import {
  getChatRunOwner,
  getChatSessionProjection,
  publishChatSessionProjectionMessages,
  reduceChatSessionProjection,
  setChatRunOwner,
} from "./history-merge.ts";
import {
  adoptStartedChatRun,
  soleActiveRunId,
  reconcileChatRunFromSessionRow,
  setChatRunError,
} from "./run-lifecycle.ts";
import { replaceChatStream, retainPersistedStreamPrefix } from "./stream-causal-boundary.ts";
import {
  historyReplacedVisibleStream,
  visibleAssistantStreamParts,
} from "./stream-reconciliation.ts";
import {
  prunePersistedAssistantStreamSegments,
  prunePersistedToolStreamMessages,
  reconcileNativeToolPreambles,
} from "./stream-segment-pruning.ts";
import { persistedCurrentToolStreamIds } from "./tool-stream-identity.ts";
import { resetToolStream } from "./tool-stream-state.ts";

export function prepareHistoryStream(
  run: NonNullable<ChatHistoryResult["inFlightRun"]>,
  messages: ChatHistoryResult["messages"],
  replayProgress?: (
    state: ChatHistoryHost,
    runId: string,
    markObservedActivity: (hasStartup: boolean) => boolean,
    usesSnapshotText: boolean,
  ) => void,
) {
  return (
    state: ChatHistoryHost,
    inFlightRunId: string,
    live: SessionProjectionRun | undefined,
    preferSnapshot: boolean,
    observedRunActivity?: boolean,
  ) => {
    const source = run.textFromMessage;
    const persisted = Array.isArray(source)
      ? source.map((index) => extractText(messages?.[index])).join("\n\n")
      : source != null && extractText(messages?.[source]);
    const bufferedText = (persisted || "") + (run.text ?? "");
    const liveSeq = live?.eventSeq;
    const usesSnapshotText =
      preferSnapshot ||
      (liveSeq !== undefined &&
        run.textThroughEventSeq !== undefined &&
        liveSeq <= run.textThroughEventSeq);
    const text = usesSnapshotText ? bufferedText : extractText(live?.message);
    const visible = text && !isHiddenAssistantStreamText(text) ? text : null;
    if (usesSnapshotText) {
      replaceChatStream(state, visible);
      if (persisted) {
        retainPersistedStreamPrefix(state, persisted);
      }
    } else {
      state.chatStream = visible;
    }
    const markObservedActivity = (hasStartup: boolean) => {
      if (
        (bufferedText ||
          (!hasStartup &&
            state.chatRunStartup?.runId !== inFlightRunId &&
            (observedRunActivity ?? state.knownAgentRunIds?.has(inFlightRunId)))) &&
        !isChatRunRecoveryStatus(state.chatRunStartup)
      ) {
        reconcileChatRunStartup(state, { state: "activity", runId: inFlightRunId });
        return true;
      }
      return false;
    };
    if (replayProgress) {
      replayProgress(state, inFlightRunId, markObservedActivity, usesSnapshotText);
    } else {
      markObservedActivity(false);
    }
  };
}

function runProjectionsUnchanged(
  previous: ReturnType<typeof getChatSessionProjection>["runs"],
  current: ReturnType<typeof getChatSessionProjection>["runs"],
  exceptRunId?: string,
): boolean {
  return [previous, current].every((runs) =>
    Object.keys(runs).every((id) => id === exceptRunId || previous[id] === current[id]),
  );
}

function hasExactHistoryTerminal(state: ChatState, runId: string): boolean {
  const { identity, message } =
    getChatSessionProjection(state).entries.findLast(
      (entry) => !entry.pending && !isContextCompactionMessage(entry.message),
    ) ?? {};
  return (
    identity?.role === "assistant" &&
    !identity.isImported &&
    (identity.id !== null || identity.sequence !== null) &&
    identity.runId === runId &&
    hasTerminalRunOutcome(message, runId)
  );
}

export function applyHistoryRun(
  state: ChatHistoryHost,
  {
    inFlightRun: run,
    sessionInfo,
    observation: { run: historyRun },
  }: Pick<ObservedChatHistoryResult, "inFlightRun" | "sessionInfo" | "observation">,
  [previousRunProjections, runProjectionsBeforeApply, currentRunProjections]: [
    atRead: ReturnType<typeof readRunProjections>,
    beforeApply: ReturnType<typeof readRunProjections>,
    afterMerge: ReturnType<typeof readRunProjections>,
  ],
  resetStream: boolean,
  applyStream?: ReturnType<typeof prepareHistoryStream>,
  observedRunActivity?: boolean,
): void {
  const hasOtherSendingRun = (runId: string) =>
    state.chatQueue.some(
      (item) => item.sendState === "sending" && item.sendRunId && item.sendRunId !== runId,
    );
  const activeRunIds = sessionInfo?.activeRunIds;
  const sole = soleActiveRunId(sessionInfo);
  const inFlightRunId = run?.runId?.trim() ?? sole;
  if (!inFlightRunId) {
    if (
      !sessionInfo ||
      !runProjectionsUnchanged(previousRunProjections, runProjectionsBeforeApply)
    ) {
      return;
    }
    const localRunId = state.chatRunId?.trim();
    if (
      localRunId &&
      sessionInfo.lastRunId !== localRunId &&
      historyRun &&
      !hasOtherSendingRun(localRunId) &&
      reconcileChatRunFromSessionRow(state, sessionInfo, {
        publishRunStatus: false,
        historyRun,
      })
    ) {
      return;
    }
    const terminalRunId =
      sessionInfo.lastRunId ??
      (localRunId && hasExactHistoryTerminal(state, localRunId) ? localRunId : undefined);
    const knownRun = terminalRunId ? currentRunProjections[terminalRunId] : undefined;
    if (
      terminalRunId &&
      (sessionInfo.status === "done" ||
        sessionInfo.status === "failed" ||
        sessionInfo.status === "killed" ||
        sessionInfo.status === "timeout") &&
      sessionInfo.hasActiveRun !== true &&
      !isSessionRunStateActive(sessionInfo) &&
      (!state.chatRunId || state.chatRunId === terminalRunId) &&
      !hasOtherSendingRun(terminalRunId) &&
      ((sessionInfo.status !== "killed" && !knownRun) ||
        state.chatRunId === terminalRunId ||
        getChatRunOwner(state) === terminalRunId)
    ) {
      retainReconnectReply(
        state,
        terminalRunId,
        resolveStoredUiConversationIdentity(state, state.sessionKey),
        state.sessionKey,
        sessionInfo.sessionId,
      );
      const failureNotice = getChatSessionProjection(state).entries.findLast(
        (entry) =>
          entry.identity?.runId === terminalRunId &&
          !entry.identity.isImported &&
          entry.identity.role === "custom" &&
          asOptionalRecord(entry.message)?.customType === "run-failed-before-reply",
      );
      const failureDetails = asOptionalRecord(asOptionalRecord(failureNotice?.message)?.details);
      const failureKind = failureDetails?.errorKind;
      const errorKind = failureKind === "state_contention" ? failureKind : undefined;
      const failureText = extractText(failureNotice?.message);
      const failureMessage =
        errorKind && failureText && typeof failureDetails?.diagnostic === "string"
          ? `${failureText}\n\n${failureDetails.diagnostic}`
          : failureText;
      const projection = reduceChatSessionProjection(state, {
        type: "runTerminal",
        runId: terminalRunId,
        ...(errorKind ? { errorKind } : {}),
        status:
          sessionInfo.status === "done"
            ? "completed"
            : sessionInfo.status === "timeout"
              ? "timeout"
              : "error",
        suppressErrorNotice: sessionInfo.suppressErrorNotice,
        errorMessage:
          sessionInfo.status === "failed" || sessionInfo.status === "timeout"
            ? (failureMessage ?? sessionInfo.lastRunError)
            : sessionInfo.lastRunError,
      });
      setChatRunOwner(state, terminalRunId);
      const terminal = projection.runs[terminalRunId];
      if (terminal?.errorMessage) {
        if (state.chatRunError?.runId !== terminalRunId || !knownRun?.errorMessage) {
          setChatRunError(
            state,
            terminal.errorMessage,
            terminalRunId,
            terminal.errorKind === "state_contention" ? terminal.errorKind : undefined,
          );
        }
      } else if (
        terminal?.status === "completed" &&
        state.chatRunError?.runId &&
        state.chatRunError.runId !== terminalRunId
      ) {
        state.chatRunError = null;
      }
      reconcileChatRunFromSessionRow(state, sessionInfo, { publishRunStatus: false });
    }
    return;
  }
  const projectedInFlightRun = currentRunProjections[inFlightRunId];
  if (
    !isSessionRunStateActive(sessionInfo ?? {}) ||
    (activeRunIds && !activeRunIds.includes(inFlightRunId)) ||
    (projectedInFlightRun && projectedInFlightRun.status !== "streaming")
  ) {
    return;
  }
  const replacesOwnedRun = Boolean(
    state.chatRunId &&
    state.chatRunId !== inFlightRunId &&
    activeRunIds &&
    !activeRunIds.includes(state.chatRunId) &&
    historyRun?.runId === state.chatRunId &&
    historyRun.sessionId === sessionInfo?.sessionId &&
    historyRun.isCurrent() &&
    !hasOtherSendingRun(inFlightRunId),
  );
  if (
    (resetStream &&
      (!state.chatRunId || replacesOwnedRun) &&
      runProjectionsUnchanged(previousRunProjections, runProjectionsBeforeApply)) ||
    (state.chatRunId === inFlightRunId &&
      projectedInFlightRun?.status === "streaming" &&
      runProjectionsUnchanged(previousRunProjections, currentRunProjections, inFlightRunId))
  ) {
    const rowStart = sole === inFlightRunId ? sessionInfo?.startedAt : null;
    adoptStartedChatRun(state, inFlightRunId, run?.startedAt, rowStart ?? null);
  }
  if (!run || state.chatRunId !== inFlightRunId) {
    return;
  }
  const live = runProjectionsBeforeApply[inFlightRunId];
  applyStream?.(
    state,
    inFlightRunId,
    live,
    replacesOwnedRun || previousRunProjections[inFlightRunId]?.message === live?.message,
    observedRunActivity,
  );
}

export function reconcileHistoryStream(
  state: ChatHistoryHost,
  retainsTranscriptIdentity: boolean,
  inFlight: boolean,
) {
  const streamReconciliation = historyStreamVisibility(state, state.chatRunId ? true : undefined);
  const pruneKeyed = () => {
    for (const message of state.chatMessages) {
      prunePersistedAssistantStreamSegments(state, message);
    }
  };
  const publishStream = (opts?: Parameters<typeof materializeVisibleAssistantStreamMessages>[2]) =>
    publishChatSessionProjectionMessages(
      state,
      materializeVisibleAssistantStreamMessages(state.chatMessages, state, opts),
    );
  pruneKeyed();
  if (retainsTranscriptIdentity && state.chatRunId) {
    reconcileNativeToolPreambles(state, state.chatRunId);
  }
  const parts = visibleAssistantStreamParts(state, streamReconciliation);
  const historyReplacedStream =
    !inFlight && historyReplacedVisibleStream(state.chatMessages, parts, streamReconciliation);
  const liveToolIds = state.toolStreamOrder ?? [];
  if (
    state.chatRunId &&
    (parts.length > 0 ||
      liveToolIds.some((id) => state.toolStreamById.get(id)?.runId === state.chatRunId)) &&
    !isChatRunRecoveryStatus(state.chatRunStartup)
  ) {
    reconcileChatRunStartup(state, { state: "activity", runId: state.chatRunId });
  }
  const persistedToolStreamIds = persistedCurrentToolStreamIds(state.chatMessages, state);
  const allToolsPersisted = liveToolIds.every((id) => persistedToolStreamIds.has(id));
  const reconcileToolStream = () => {
    if (allToolsPersisted) {
      resetToolStream(state, { preserveStreamSegments: state.chatRunId !== null });
    } else {
      prunePersistedToolStreamMessages(state, persistedToolStreamIds);
    }
  };
  if (!parts.length || historyReplacedStream) {
    if (state.chatRunId && historyReplacedStream) {
      retainPersistedStreamPrefix(state);
    }
    reconcileToolStream();
  } else if (!state.chatRunId) {
    publishStream();
    resetToolStream(state);
  } else if (persistedToolStreamIds.size) {
    publishStream({
      includeCurrent: false,
      requirePersistedTool: !allToolsPersisted,
      persistCommentary: true,
    });
    pruneKeyed();
    reconcileToolStream();
  }
  if (!state.chatRunId) {
    state.chatStream = null;
  }
}
