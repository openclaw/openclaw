import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isAssistantHeartbeatAckForDisplay } from "../../lib/chat/heartbeat-display.ts";
import { extractText } from "../../lib/chat/message-extract.ts";
import { isHiddenAssistantStreamText } from "../../lib/chat/message-visibility.ts";
import { gatewayRunStart, isSessionRunStateActive } from "../../lib/session-run-state.ts";
import { resolveStoredUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import { hasTerminalRunOutcome } from "./chat-assistant-reply.ts";
import type { prepareHistoryStream } from "./chat-history-live-stream.ts";
import type { ObservedChatHistoryResult } from "./chat-history-snapshot.ts";
import { isContextCompactionMessage, workingStartTime } from "./chat-progress.ts";
import { retainReconnectReply } from "./chat-reconnect-reply.ts";
import type { ChatHistoryHost, ChatState } from "./chat-state-contract.ts";
import {
  getChatRunOwner,
  getChatSessionProjection,
  readChatSessionProjectionScope,
  reduceChatSessionProjection,
  setChatRunOwner,
} from "./history-merge.ts";
import {
  adoptStartedChatRun,
  reconcileChatRunFromSessionRow,
  setChatRunError,
} from "./run-lifecycle.ts";
import { materializeVisibleStreamState } from "./stream-reconciliation.ts";

export function materializeVisibleAssistantStreamMessages(
  messages: unknown[],
  state: ChatState,
  opts: {
    includeCurrent?: boolean;
    requirePersistedTool?: boolean;
    replacementMessages?: unknown[];
    persistCommentary?: boolean;
  } = {},
): unknown[] {
  return materializeVisibleStreamState(messages, state, {
    ...opts,
    ...historyStreamVisibility(state, opts.persistCommentary),
  });
}

export function historyStreamVisibility(
  state: ChatState,
  persistCommentary = state.settings?.chatPersistCommentary !== false,
) {
  return {
    persistCommentary,
    isHiddenAssistantMessage: isAssistantHeartbeatAckForDisplay,
    isHiddenStreamText: isHiddenAssistantStreamText,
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

export function readRunProjections(state: ChatState, sessionKey: string, agentId?: string) {
  return getChatSessionProjection(
    state,
    readChatSessionProjectionScope(state, { sessionKey, agentId }),
  ).runs;
}

export const receivedTails = new WeakMap<object, unknown>();
export { projectedPrompts } from "./chat-outbox-owner.ts";
export const submittedChatLeaves = new WeakMap<object, (leaf?: string | null) => boolean>();
export function applyHistoryRun(
  state: ChatHistoryHost,
  {
    kind,
    messages: rows,
    inFlightRun: run,
    sessionInfo,
    observation: { run: historyRun },
  }: ObservedChatHistoryResult & { kind?: "delta" },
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
  const activeRunIds = Array.isArray(sessionInfo?.activeRunIds)
    ? sessionInfo.activeRunIds
    : undefined;
  const soleActiveRunId = activeRunIds?.length === 1 ? activeRunIds[0] : undefined;
  const inFlightRunId =
    run?.runId?.trim() ??
    (state.chatRunId && soleActiveRunId !== state.chatRunId ? soleActiveRunId : undefined);
  if (!inFlightRunId) {
    if (
      !sessionInfo ||
      !runProjectionsUnchanged(previousRunProjections, runProjectionsBeforeApply)
    ) {
      return;
    }
    receivedTails.set(sessionInfo, kind ? asOptionalRecord(rows?.at(-1))?.message : rows?.at(-1));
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
          sessionInfo.status === "killed"
            ? sessionInfo.lastRunError
            : (failureMessage ??
              (sessionInfo.status === "done" ? undefined : sessionInfo.lastRunError)),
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
  const start = gatewayRunStart(
    state.sessionKey,
    inFlightRunId,
    sessionInfo,
    state,
    run?.startedAt,
  );
  const startedAt =
    workingStartTime(state.sessionKey, start) ??
    (state.chatRunId === inFlightRunId ? asFiniteNumber(state.chatStreamStartedAt) : undefined);
  if (
    (resetStream &&
      (!state.chatRunId || replacesOwnedRun) &&
      runProjectionsUnchanged(previousRunProjections, runProjectionsBeforeApply)) ||
    (state.chatRunId === inFlightRunId &&
      projectedInFlightRun?.status === "streaming" &&
      runProjectionsUnchanged(previousRunProjections, currentRunProjections, inFlightRunId))
  ) {
    adoptStartedChatRun(state, inFlightRunId, startedAt ?? Date.now());
  }
  if (!run || state.chatRunId !== inFlightRunId) {
    return;
  }
  if (start?.source === "snapshot" && startedAt != null) {
    state.chatSnapshotStart = { ...start, startedAt, sessionKey: state.sessionKey };
  }
  const live = runProjectionsBeforeApply[inFlightRunId];
  applyStream?.(
    state,
    inFlightRunId,
    live,
    replacesOwnedRun || previousRunProjections[inFlightRunId]?.message === live?.message,
    observedRunActivity,
    startedAt,
  );
}
