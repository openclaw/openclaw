import {
  hasSessionProjectionAcceptedFinal,
  reduceSessionProjectionRunEvent,
} from "../../packages/gateway-client/src/session-projection.js";
import { isSameSessionOccurrence } from "../config/sessions/session-archive-undo.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import type { ChatLog, ChatLogOperations } from "./components/chat-log.js";
import {
  extractTextFromMessage,
  extractTuiAbortedText,
  formatTuiAbortDiagnostic,
  isCommandMarkedMessage,
} from "./tui-formatters.js";
import { extractTuiImageSources } from "./tui-images.js";
import type { TuiQueuedSessionScope } from "./tui-message-queue.js";
import { createTuiRunLifecycle } from "./tui-run-lifecycle.js";
import {
  captureTuiSessionSelection,
  matchesSelectedTuiSession,
  matchesTuiSessionMetadata,
  readTuiSessionUserMessage,
} from "./tui-session-events.js";
import {
  getTuiSessionProjection,
  hasDisplayableTuiSessionFinal,
  isIdentityOnlyTuiSessionInvalidation,
  isFailedTuiRunStatus,
  projectTuiSessionMessage,
  projectTuiSessionFinal,
  readTuiSessionProjectionScope,
  reduceTuiSessionProjection,
} from "./tui-session-projection.js";
import { TuiSessionRunCoordinator } from "./tui-session-run-coordinator.js";
import {
  clearPendingSubmit,
  getPendingSubmitAcceptedRunId,
  hasPendingSubmit,
} from "./tui-submit-state.js";
import { renderTuiActivityItem, renderTuiToolEvent } from "./tui-tool-activity.js";
import type {
  AgentEvent,
  BtwEvent,
  ChatEvent,
  SessionChangedEvent,
  SessionMessageEvent,
  TuiHistoryLoadResult,
  TuiHistoryRecovery,
  TuiSessionRow,
} from "./tui-types.js";

const ACTIVITY_PHASES = new Set(["start", "finishing", "end", "error"]);

type EventHandlerContext = Omit<
  Parameters<typeof createTuiRunLifecycle>[0],
  "runCoordinator" | "chatLog" | "btw"
> & {
  chatLog: ChatLogOperations & Partial<Pick<ChatLog, "showFailureHint">>;
  btw: {
    showResult: (params: Pick<BtwEvent, "question" | "text" | "isError" | "runId">) => void;
    clear: () => void;
  };
  updateFooter: () => void;
  loadHistory: () => Promise<TuiHistoryLoadResult>;
  hasPendingHistory?: () => boolean;
  pendingHistoryRecovery?: () => TuiHistoryRecovery | undefined;
  invalidateOpeningHistory?: () => void;
  onSessionSnapshot?: (sessionId: string, row: TuiSessionRow) => void;
  confirmSessionReset?: (source: "snapshot" | "drain") => boolean;
  applySessionEventRow?: (row: TuiSessionRow) => boolean;
  noteLocalRunId?: (runId: string) => void;
  isLocalBtwRunId?: (runId: string) => boolean;
  forgetLocalBtwRunId?: (runId: string, outcome?: "empty") => void;
  pauseMessageQueue?: (scope?: TuiQueuedSessionScope) => void;
};

export function createEventHandlers(context: EventHandlerContext) {
  const {
    chatLog,
    btw,
    tui,
    state,
    setActivityStatus,
    refreshSessionInfo,
    applySessionEventRow,
    loadHistory,
    noteLocalRunId,
    isLocalRunId,
    isLocalBtwRunId,
    forgetLocalBtwRunId,
    localMode,
  } = context;
  const runCoordinator = new TuiSessionRunCoordinator({
    state,
    loadHistory,
    pendingHistoryRecovery: context.pendingHistoryRecovery,
    hasDisplayedFailure: (runId) => chatLog.showFailureHint?.(runId) ?? false,
    restoreTerminalError: (message) => chatLog.addSystem(message),
    requestRender: (force) => tui.requestRender(force),
    finalizeHistoryOwnedRun: ({ runId, result, previouslyDisplayed }) => {
      const outcome = isTrackedRun(runId) && result.loaded ? result.runOutcome.state : undefined;
      clearPendingSubmit(state, runId);
      finalizeRun({
        runId,
        wasActiveRun:
          state.activeChatRunId === runId || (!state.activeChatRunId && !hasPendingSubmit(state)),
        status: outcome === "failed" ? "error" : "idle",
        runOutcome:
          outcome === "completed" ? "completed" : outcome === "interrupted" ? "aborted" : undefined,
        displayedFinal: result.loaded || previouslyDisplayed,
        reconcileIdle: false,
      });
    },
    replayHistoryRunEvent: (event) => handleChatEvent(event),
  });
  const {
    sessionRuns,
    finalizedRuns,
    finalizedRunsWithDisplay,
    pendingNewSessionRunIds,
    persistedTerminalRunIds,
    completedRuns,
    postFinalizingRuns,
    streamAssembler,
  } = runCoordinator;
  const {
    acknowledgeChatRun,
    applyFallbackStepModelUpdate,
    armStreamingWatchdog,
    clearPendingTerminalLifecycleError,
    clearStreamingWatchdog,
    clearStaleStreamingIfNoTrackedRunRemains,
    clearTrackedRunState,
    finalizeRun,
    flushPendingHistoryRefreshIfIdle,
    hasConcurrentActiveRun,
    maybeRefreshHistoryForRun,
    pauseStreamingWatchdog,
    reconnectStreamingWatchdog,
    renderTerminalRunError,
    scheduleTerminalLifecycleError,
    syncSessionKey,
    terminateRun,
  } = createTuiRunLifecycle({ ...context, runCoordinator });

  const isTrackedRun = (runId: string) =>
    state.activeChatRunId === runId ||
    getPendingSubmitAcceptedRunId(state) === runId ||
    sessionRuns.has(runId);

  const hasAbortedText = (evt: ChatEvent) =>
    Boolean(extractTuiAbortedText(evt.message, state.showThinking).trim()) ||
    streamAssembler.hasDisplayText(evt.runId);

  const eventHandler =
    <T extends object>(handle: (event: T) => void) =>
    (payload: unknown) => {
      if (!payload || typeof payload !== "object") {
        return;
      }
      syncSessionKey();
      handle(payload as T);
    };

  const handleChatEvent = eventHandler((evt: ChatEvent) => {
    if (!matchesSelectedTuiSession(state, evt)) {
      return;
    }
    if (runCoordinator.isHistoryTerminalDiagnosticRun(evt.runId)) {
      return;
    }
    const isPendingChatRun = getPendingSubmitAcceptedRunId(state) === evt.runId;
    const protectStream =
      (Number.isSafeInteger(evt.seq) && (evt.seq ?? -1) >= 0) ||
      (localMode === true &&
        state.pendingSubmit?.runId === evt.runId &&
        isLocalRunId?.(evt.runId) === true);
    if (!protectStream && !isPendingChatRun && runCoordinator.isRetiredOrphanRun(evt.runId)) {
      return;
    }
    if (runCoordinator.isHistoryReloadingRun(evt.runId)) {
      runCoordinator.deferHistoryRunEvent(evt);
      return;
    }
    const reducedRun = reduceSessionProjectionRunEvent(
      getTuiSessionProjection(state),
      evt,
      readTuiSessionProjectionScope(state),
    );
    if (!reducedRun) {
      return;
    }
    const previousProjectedRun = reducedRun.previousRun;
    state.sessionProjection = reducedRun.projection;
    if (
      (evt.state === "final" &&
        isFailedTuiRunStatus(previousProjectedRun?.status) &&
        !hasAbortedText(evt)) ||
      (evt.state === "aborted" && previousProjectedRun?.status === "aborted")
    ) {
      clearStaleStreamingIfNoTrackedRunRemains();
      return;
    }
    if (finalizedRuns.has(evt.runId)) {
      if (evt.state === "delta") {
        return;
      }
      if (evt.state === "error" && finalizedRunsWithDisplay.has(evt.runId)) {
        const lateError = evt.errorMessage?.trim();
        if (
          lateError &&
          !runCoordinator.liveTerminalErrorMessages.has(evt.runId) &&
          state.sessionProjection.runs[evt.runId]?.errorMessage === lateError
        ) {
          renderTerminalRunError({ runId: evt.runId, errorMessage: lateError });
          tui.requestRender(true);
          return;
        }
        clearStaleStreamingIfNoTrackedRunRemains();
        return;
      }
      if (evt.state === "final") {
        const hasLateDisplayableFinal =
          hasDisplayableTuiSessionFinal(evt, state.showThinking) &&
          (!finalizedRunsWithDisplay.has(evt.runId) ||
            !hasSessionProjectionAcceptedFinal(previousProjectedRun, evt.message));
        if (!hasLateDisplayableFinal) {
          clearStaleStreamingIfNoTrackedRunRemains();
          return;
        }
      }
    }
    const firstEventFinal =
      localMode &&
      evt.state === "final" &&
      !isFailedTuiRunStatus(previousProjectedRun?.status) &&
      !sessionRuns.has(evt.runId) &&
      !completedRuns.has(evt.runId) &&
      !finalizedRuns.has(evt.runId);
    acknowledgeChatRun(evt.runId, { protectStream });
    const isLocalBtwRun = isLocalBtwRunId?.(evt.runId) ?? false;
    const isLocalChatRun = isLocalRunId?.(evt.runId) ?? false;
    const isNewOptimisticRun =
      hasPendingSubmit(state) &&
      !isLocalBtwRun &&
      (isPendingChatRun || (isLocalChatRun && evt.runId !== state.activeChatRunId));
    if (isNewOptimisticRun) {
      noteLocalRunId?.(evt.runId);
    }
    if (isNewOptimisticRun || isPendingChatRun) {
      clearPendingSubmit(state, evt.runId);
    }
    if (!state.activeChatRunId && !isLocalBtwRun) {
      state.activeChatRunId = evt.runId;
    }
    switch (evt.state) {
      case "delta": {
        setActivityStatus("streaming");
        if (state.activeChatRunId === evt.runId) {
          armStreamingWatchdog(evt.runId);
        }
        if (evt.replace === true) {
          streamAssembler.drop(evt.runId);
        }
        const displayText = streamAssembler.ingestDelta(evt.runId, evt.message, state.showThinking);
        if (displayText === null && evt.replace !== true) {
          return;
        }
        chatLog.updateAssistant(displayText ?? "", evt.runId);
        break;
      }
      case "final": {
        const wasActiveRun = state.activeChatRunId === evt.runId;
        const failed = state.sessionProjection.runs[evt.runId]?.stopReason === "error";
        if (!evt.message && isLocalBtwRun) {
          forgetLocalBtwRunId?.(evt.runId, "empty");
          runCoordinator.noteFinalizedRun(evt.runId);
          clearStaleStreamingIfNoTrackedRunRemains();
          tui.requestRender(true);
          return;
        }
        const command = isCommandMarkedMessage(evt.message);
        const forceRender = !evt.message || command;
        let displayedFinal = command;
        if (forceRender) {
          maybeRefreshHistoryForRun(evt.runId, {
            allowLocalWithoutDisplayableFinal: !evt.message,
            wasPendingChatRun: isPendingChatRun,
          });
          if (command) {
            const text = extractTextFromMessage(evt.message);
            if (text) {
              chatLog.addSystem(text);
            }
          } else {
            chatLog.dropAssistant(evt.runId);
          }
        } else {
          const hasStreamedText = streamAssembler.hasDisplayText(evt.runId);
          const finalText = streamAssembler.finalize(
            evt.runId,
            evt.message,
            state.showThinking,
            evt.errorMessage,
          );
          displayedFinal = finalText !== "(no output)" || Boolean(isLocalRunId?.(evt.runId));
          if (displayedFinal) {
            projectTuiSessionFinal(state, evt, finalText, hasStreamedText);
          }
          maybeRefreshHistoryForRun(evt.runId, {
            hasDisplayableFinal: displayedFinal,
            wasPendingChatRun: isPendingChatRun,
          });
          if (displayedFinal) {
            chatLog.finalizeAssistant(finalText, evt.runId, extractTuiImageSources(evt.message));
          } else {
            chatLog.dropAssistant(evt.runId);
          }
        }
        finalizeRun({
          runId: evt.runId,
          wasActiveRun,
          status: failed ? "error" : "idle",
          runOutcome: failed ? undefined : "completed",
          firstEventFinal,
          displayedFinal,
        });
        tui.requestRender(forceRender);
        return;
      }
      case "aborted": {
        forgetLocalBtwRunId?.(evt.runId);
        const wasActiveRun = state.activeChatRunId === evt.runId;
        const hasDisplayableAbortedText = hasAbortedText(evt);
        const abortedText = streamAssembler.finalize(evt.runId, evt.message, state.showThinking);
        if (hasDisplayableAbortedText) {
          chatLog.finalizeAssistant(abortedText, evt.runId);
        }
        const diagnostic = formatTuiAbortDiagnostic(evt.errorMessage);
        if (evt.stopReason !== "superseded") {
          chatLog.addSystem(diagnostic ? `run aborted: ${diagnostic}` : "run aborted");
        }
        terminateRun({
          runId: evt.runId,
          wasActiveRun,
          status: "aborted",
          localModelMayStillBeFinishing: evt.localModelMayStillBeFinishing,
        });
        maybeRefreshHistoryForRun(evt.runId, {
          hasDisplayableFinal: hasDisplayableAbortedText,
        });
        break;
      }
      case "error":
        forgetLocalBtwRunId?.(evt.runId);
        renderTerminalRunError({
          runId: evt.runId,
          errorMessage: evt.errorMessage ?? "unknown",
        });
    }
    tui.requestRender();
  });

  const readSessionEvent = (evt: SessionChangedEvent | SessionMessageEvent) => {
    const sessionId = typeof evt.sessionId === "string" ? evt.sessionId : null;
    const matchesCurrent = sessionId === state.currentSessionId;
    const snapshotSessionId = sessionId ?? state.currentSessionId;
    const row = evt.session;
    const snapshot =
      row &&
      (!row.sessionId || row.sessionId === snapshotSessionId) &&
      matchesTuiSessionMetadata(state, row)
        ? row
        : undefined;
    return { sessionId, matchesCurrent, snapshot };
  };

  const handleSessionsChangedEvent = eventHandler((evt: SessionChangedEvent) => {
    if (!matchesSelectedTuiSession(state, evt, { requireAliasOwnership: true })) {
      if (evt.reason === "reset" && evt.sessionKey) {
        const agentId =
          evt.agentId ?? parseAgentSessionKey(evt.sessionKey)?.agentId ?? state.agentDefaultId;
        context.pauseMessageQueue?.({ agentId, sessionKey: evt.sessionKey });
      }
      return;
    }

    if (evt.phase === "message") {
      const matchesCurrentSessionId =
        typeof evt.sessionId !== "string" ||
        !state.currentSessionId ||
        evt.sessionId === state.currentSessionId;
      if (!matchesCurrentSessionId || !isIdentityOnlyTuiSessionInvalidation(evt)) {
        return;
      }
      void runCoordinator.queueHistoryReload();
      return;
    }

    const persistedRunId = evt.clientRunId || evt.runId;
    if (persistedRunId && (evt.phase === "end" || evt.phase === "error")) {
      runCoordinator.notePersistedRun(persistedRunId);
      if (pendingNewSessionRunIds.delete(persistedRunId) || isTrackedRun(persistedRunId)) {
        if (evt.phase === "end") {
          const displayedRunIds = finalizedRunsWithDisplay.has(persistedRunId)
            ? [persistedRunId]
            : [];
          runCoordinator.pendingHistoryRefresh = false;
          void runCoordinator.queueHistoryReload(
            [persistedRunId],
            [persistedRunId],
            displayedRunIds,
          );
        } else {
          void refreshSessionInfo?.();
        }
      }
      flushPendingHistoryRefreshIfIdle();
      return;
    }
    if (evt.reason !== "new" && evt.reason !== "reset") {
      return clearStaleStreamingIfNoTrackedRunRemains(evt);
    }

    const { sessionId: nextSessionId, matchesCurrent, snapshot: row } = readSessionEvent(evt);
    const snapshot = nextSessionId && row?.sessionId ? row : undefined;
    const occurrence = state.sessionOccurrence;
    const sameOccurrence =
      nextSessionId && matchesCurrent && snapshot?.lifecycleRevision && occurrence
        ? isSameSessionOccurrence(occurrence, {
            sessionId: nextSessionId,
            lifecycleRevision: snapshot.lifecycleRevision,
          })
        : undefined;
    const replacesKnownSession =
      sameOccurrence === false ||
      (state.currentSessionId !== null && nextSessionId !== null && !matchesCurrent);
    const { runIds, finalizedRunIds, displayedRunIds } =
      runCoordinator.collectTrackedSessionRunIds();
    const preserveRuns = evt.reason === "new" && !replacesKnownSession && runIds.size > 0;
    if (!preserveRuns) {
      if (sameOccurrence) {
        if (evt.reason === "reset" && context.confirmSessionReset?.("snapshot")) {
          return;
        }
        if (!context.hasPendingHistory?.()) {
          void runCoordinator.queueHistoryReload();
        }
        return;
      }
      context.pauseMessageQueue?.();
      state.sessionGeneration = (state.sessionGeneration ?? 0) + 1;
      reduceTuiSessionProjection(state, {
        type: "sessionReset",
        scope: readTuiSessionProjectionScope(state),
      });
      clearTrackedRunState();
      state.activeChatRunId = null;
      state.activityStatus = "idle";
      setActivityStatus("idle");
    }
    if (nextSessionId) {
      state.currentSessionId = nextSessionId;
      if (snapshot?.lifecycleRevision) {
        context.onSessionSnapshot?.(nextSessionId, snapshot);
      }
    }
    if (typeof evt.updatedAt === "number" || evt.updatedAt === null) {
      state.sessionInfo.updatedAt = evt.updatedAt;
    }
    if (preserveRuns) {
      if (!sameOccurrence) {
        context.invalidateOpeningHistory?.();
      }
      const persistedRunIds: string[] = [];
      for (const runId of runIds) {
        if (persistedTerminalRunIds.has(runId)) {
          persistedRunIds.push(runId);
        } else {
          pendingNewSessionRunIds.add(runId);
        }
      }
      void runCoordinator.queueHistoryReload(persistedRunIds, persistedRunIds, displayedRunIds);
      tui.requestRender();
      return;
    }
    getTuiSessionProjection(state);
    const selection = captureTuiSessionSelection(state);
    const generation = state.sessionGeneration;
    const historyReload = runCoordinator.queueHistoryReload(
      runIds.size > 0 ? runIds : undefined,
      finalizedRunIds,
      displayedRunIds,
    );
    void historyReload.then((current) => {
      if (
        current &&
        evt.reason === "reset" &&
        generation === state.sessionGeneration &&
        matchesSelectedTuiSession(state, selection) &&
        selection.agentId === state.currentAgentId
      ) {
        context.confirmSessionReset?.("drain");
      }
    });
    tui.requestRender();
  });

  const handleSessionMessageEvent = eventHandler((evt: SessionMessageEvent) => {
    if (!matchesSelectedTuiSession(state, evt, { requireAliasOwnership: true })) {
      return;
    }
    const { sessionId, matchesCurrent, snapshot } = readSessionEvent(evt);
    const currentUpdatedAt = state.sessionInfo.updatedAt;
    const priorSession = evt.sessionId && state.currentSessionId && !matchesCurrent;
    const isOlderSnapshot =
      typeof evt.updatedAt === "number" && evt.updatedAt < (currentUpdatedAt ?? evt.updatedAt);
    if (
      priorSession &&
      (typeof evt.updatedAt !== "number" ||
        (typeof currentUpdatedAt === "number" && evt.updatedAt <= currentUpdatedAt))
    ) {
      return;
    }

    if (!isOlderSnapshot) {
      if (sessionId !== null) {
        state.currentSessionId = sessionId;
        getTuiSessionProjection(state);
      }
      if (typeof evt.updatedAt === "number" || evt.updatedAt === null) {
        state.sessionInfo.updatedAt = evt.updatedAt;
      }
    }

    const appliedRow = !isOlderSnapshot && snapshot && applySessionEventRow?.(snapshot);
    const unboundDisplayedRunIds = [...finalizedRunsWithDisplay.keys()].filter(
      (runId) => !persistedTerminalRunIds.has(runId),
    );
    const authoritativeRunId = projectTuiSessionMessage(state, evt, unboundDisplayedRunIds);
    if (authoritativeRunId) {
      runCoordinator.notePersistedRun(authoritativeRunId);
    }
    const liveUserMessage = readTuiSessionUserMessage(evt);
    if (liveUserMessage) {
      chatLog.addLiveUser(liveUserMessage.text, liveUserMessage);
      tui.requestRender();
    }

    if (
      runCoordinator.routeSessionMessageRefresh(Boolean(liveUserMessage || authoritativeRunId)) &&
      !appliedRow
    ) {
      void refreshSessionInfo?.();
    }
  });

  const handleAgentEvent = eventHandler((evt: AgentEvent) => {
    const { runId, stream, data } = evt;
    const phase = typeof data?.phase === "string" ? data.phase : "";
    const tracked = isTrackedRun(runId);
    const finalized = finalizedRuns.has(runId);
    const starting =
      stream === "lifecycle" &&
      phase === "start" &&
      !finalized &&
      !isLocalBtwRunId?.(runId) &&
      matchesSelectedTuiSession(state, evt);
    if (!starting && !tracked && !finalized) {
      return;
    }
    const isActiveRun = runId === state.activeChatRunId;
    if (tracked && applyFallbackStepModelUpdate(evt)) {
      if (isActiveRun) {
        armStreamingWatchdog(runId);
      }
      context.updateFooter();
      tui.requestRender();
      return;
    }
    if (stream === "run_status" && isActiveRun) {
      if (phase === "waiting_for_model") {
        pauseStreamingWatchdog();
        setActivityStatus(
          data?.reason === "slot"
            ? "Waiting for a free model slot"
            : "Waiting for the local model to respond",
        );
      } else if (
        phase === "retrying" &&
        (data?.reason === "offline" || data?.reason === "silent")
      ) {
        pauseStreamingWatchdog();
        setActivityStatus(
          data.reason === "offline" ? "Waiting for network" : "Waiting for the AI service",
        );
      } else if (phase === "starting_model") {
        armStreamingWatchdog(runId);
        setActivityStatus("running");
      } else {
        return;
      }
      tui.requestRender();
      return;
    }
    if (stream === "item" || stream === "tool") {
      if (stream === "tool" && isActiveRun) {
        armStreamingWatchdog(runId);
      }
      const render = stream === "tool" ? renderTuiToolEvent : renderTuiActivityItem;
      if (render({ chatLog, event: evt, verboseLevel: state.sessionInfo.verboseLevel })) {
        tui.requestRender();
      }
      return;
    }
    if (stream === "lifecycle") {
      const isPendingRun = runId === getPendingSubmitAcceptedRunId(state);
      if (starting || isPendingRun) {
        runCoordinator.noteSessionRun(runId, { protectStream: true });
        if (isPendingRun) {
          state.activeChatRunId = runId;
          noteLocalRunId?.(runId);
          clearPendingSubmit(state, runId);
        } else if (!tracked && !state.activeChatRunId) {
          state.activeChatRunId = runId;
        }
      }
      if (phase && phase !== "error") {
        clearPendingTerminalLifecycleError(runId);
      }
      const terminal = phase === "end" || phase === "error";
      const foreground = state.activeChatRunId === runId;
      if (phase === "finishing") {
        runCoordinator.notePostFinalizingRun(runId);
      } else if (terminal) {
        const wasFinalizing = postFinalizingRuns.delete(runId);
        if (!foreground && !wasFinalizing) {
          return;
        }
      } else if (!foreground) {
        return;
      } else if (phase) {
        armStreamingWatchdog(runId);
      }
      if (
        ACTIVITY_PHASES.has(phase) &&
        (hasConcurrentActiveRun(runId) || hasPendingSubmit(state))
      ) {
        return;
      }
      switch (phase) {
        case "start":
          if (localMode && data?.explicitFollowup === true) {
            chatLog.addSystem("Your followup has started.");
          }
          setActivityStatus("running");
          break;
        case "finishing":
          clearStreamingWatchdog();
          setActivityStatus("finishing context", undefined, finalized ? "post-final" : undefined);
          break;
        case "end":
          if (!localMode || !isLocalRunId?.(runId) || finalized) {
            const runStatus = state.sessionProjection?.runs[runId]?.status;
            if (runStatus === "error" || runStatus === "timeout") {
              setActivityStatus("error");
            } else {
              setActivityStatus("idle", runStatus === "aborted" ? "aborted" : "completed");
            }
          }
          break;
        case "error":
          if (typeof data?.endedAt === "number" && foreground) {
            const errorMessage =
              typeof data.error === "string"
                ? data.error
                : typeof data.errorMessage === "string"
                  ? data.errorMessage
                  : "unknown";
            scheduleTerminalLifecycleError(runId, errorMessage);
          }
          setActivityStatus("error");
      }
      tui.requestRender(terminal);
    }
  });

  const handleBtwEvent = eventHandler((evt: BtwEvent) => {
    if (
      evt.kind !== "btw" ||
      !matchesSelectedTuiSession(state, evt) ||
      (localMode && (!evt.runId || !isLocalBtwRunId?.(evt.runId)))
    ) {
      return;
    }
    const question = evt.question.trim();
    if (!question || !evt.text.trim()) {
      return;
    }
    btw.showResult({ question, text: evt.text, isError: evt.isError, runId: evt.runId });
    tui.requestRender();
  });

  const reconcileHistoryAfterGap = () => {
    reduceTuiSessionProjection(state, {
      type: "transportGap",
      scope: readTuiSessionProjectionScope(state),
    });
    const { runIds, displayedRunIds } = runCoordinator.collectTrackedSessionRunIds();
    runCoordinator.queueGapHistoryReload(runIds, displayedRunIds);
  };

  return {
    handleChatEvent,
    handleAgentEvent,
    handleBtwEvent,
    handleSessionsChangedEvent,
    handleSessionMessageEvent,
    pauseStreamingWatchdog,
    reconnectStreamingWatchdog,
    consumeCompletedRunForPendingSend: (runId: string) => completedRuns.delete(runId),
    isRunObserved: (runId: string) => sessionRuns.has(runId),
    captureHistoryRunMembership: () => runCoordinator.captureHistoryRunMembership(),
    reconcileHistoryAfterGap,
    flushPendingHistoryRefreshIfIdle,
    dispose: clearTrackedRunState,
  };
}
