import { classifyFailoverReasonCore } from "../agents/failover/classify-core.js";
import { isAuthErrorMessage } from "../agents/failover/message-patterns.js";
import { resolveProviderDisplayName } from "../agents/provider-display-name.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { formatRawAssistantErrorForUi } from "../shared/assistant-error-format.js";
import type { SetTuiActivityStatus, TuiRunOutcome } from "./tui-activity-status.js";
import { formatPrimitiveString } from "./tui-formatters.js";
import { matchesSelectedTuiSession } from "./tui-session-events.js";
import type { TuiSessionRunCoordinator } from "./tui-session-run-coordinator.js";
import {
  clearPendingSubmit,
  clearPendingSubmitDraft,
  getPendingSubmitAcceptedRunId,
  hasPendingSubmit,
} from "./tui-submit-state.js";
import type {
  AgentEvent,
  SessionChangedEvent,
  TuiHistoryRunOutcome,
  TuiStateAccess,
} from "./tui-types.js";

const DEFAULT_STREAMING_WATCHDOG_MS = 30_000;
const LIFECYCLE_ERROR_RETRY_GRACE_MS = 15_000;
const LOCAL_MODEL_CANCELLATION_NOTICE =
  "Cancellation requested; the local model may still be finishing.";
const STREAMING_WATCHDOG_USER_MESSAGE =
  "This response is taking longer than expected. Still waiting for the current run.";

type TuiRunLifecycleContext = {
  state: TuiStateAccess;
  runCoordinator: TuiSessionRunCoordinator;
  chatLog: {
    showFailureHint?: (runId: string, hint?: string) => boolean;
    addSystem: (text: string) => void;
    addPendingSystem: (runId: string, text: string) => void;
    dismissPendingSystem: (runId: string) => void;
    finishAssistant?: (runId: string) => void;
  };
  btw: { clear: () => void };
  tui: { requestRender: (force?: boolean) => void };
  setActivityStatus: SetTuiActivityStatus;
  refreshSessionInfo?: () => Promise<void>;
  isLocalRunId?: (runId: string) => boolean;
  forgetLocalRunId?: (runId: string) => void;
  clearLocalRunIds?: () => void;
  clearLocalBtwRunIds?: () => void;
  streamingWatchdogMs?: number;
  localMode?: boolean;
};

export function createTuiRunLifecycle(context: TuiRunLifecycleContext) {
  const {
    state,
    runCoordinator,
    chatLog,
    btw,
    tui,
    setActivityStatus,
    refreshSessionInfo,
    isLocalRunId,
    forgetLocalRunId,
    clearLocalRunIds,
    clearLocalBtwRunIds,
    localMode,
  } = context;
  const { sessionRuns, liveTerminalErrorMessages } = runCoordinator;
  const pendingTerminalLifecycleErrors = new Map<string, ReturnType<typeof setTimeout>>();
  const streamingWatchdogMs =
    typeof context.streamingWatchdogMs === "number" &&
    Number.isFinite(context.streamingWatchdogMs) &&
    context.streamingWatchdogMs >= 0
      ? Math.floor(context.streamingWatchdogMs)
      : resolveTimeoutMs("tui.streaming-watchdog", DEFAULT_STREAMING_WATCHDOG_MS);

  let lastSessionKey = state.currentSessionKey;
  let reconnectPendingRunId: string | null = null;
  let streamingWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  let streamingWatchdogRunId: string | null = null;
  let cancellationNoticeTimer: ReturnType<typeof setTimeout> | undefined;

  const clearCancellationNotice = () => {
    clearTimeout(cancellationNoticeTimer);
    cancellationNoticeTimer = undefined;
    if (state.activityStatus === LOCAL_MODEL_CANCELLATION_NOTICE) {
      setActivityStatus("idle");
    }
  };

  const flushPendingHistoryRefreshIfIdle = () => {
    if (state.activeChatRunId || hasPendingSubmit(state)) {
      return;
    }
    if (!runCoordinator.pendingHistoryRefresh) {
      return;
    }
    runCoordinator.pendingHistoryRefresh = false;
    void runCoordinator.queueHistoryReload();
  };

  const clearStreamingWatchdog = () => {
    clearTimeout(streamingWatchdogTimer ?? undefined);
    streamingWatchdogTimer = null;
    streamingWatchdogRunId = null;
  };

  const clearPendingTerminalLifecycleError = (runId: string) => {
    clearTimeout(pendingTerminalLifecycleErrors.get(runId));
    pendingTerminalLifecycleErrors.delete(runId);
  };

  const clearTrackedRunState = () => {
    runCoordinator.clear();
    clearPendingSubmit(state);
    reconnectPendingRunId = null;
    clearLocalRunIds?.();
    clearLocalBtwRunIds?.();
    pendingTerminalLifecycleErrors.forEach(clearTimeout);
    pendingTerminalLifecycleErrors.clear();
    btw.clear();
    clearStreamingWatchdog();
    clearCancellationNotice();
  };

  const armStreamingWatchdog = (runId: string) => {
    clearCancellationNotice();
    if (streamingWatchdogMs <= 0) {
      return;
    }
    clearTimeout(streamingWatchdogTimer ?? undefined);
    streamingWatchdogRunId = runId;
    streamingWatchdogTimer = setTimeout(() => {
      streamingWatchdogTimer = null;
      if (streamingWatchdogRunId !== runId || state.activeChatRunId !== runId) {
        return;
      }
      streamingWatchdogRunId = null;
      if (reconnectPendingRunId === runId) {
        reconnectPendingRunId = null;
        state.activeChatRunId = null;
        state.activityStatus = "idle";
        setActivityStatus("idle");
        runCoordinator.pendingHistoryRefresh = false;
        void runCoordinator.queueHistoryReload();
        tui.requestRender();
        return;
      }
      chatLog.addPendingSystem(runId, STREAMING_WATCHDOG_USER_MESSAGE);
      tui.requestRender();
    }, streamingWatchdogMs);
    streamingWatchdogTimer.unref?.();
  };

  const syncSessionKey = () => {
    if (state.currentSessionKey === lastSessionKey) {
      return;
    }
    lastSessionKey = state.currentSessionKey;
    clearCancellationNotice();
    if (!state.activeChatRunId && !hasPendingSubmit(state)) {
      clearTrackedRunState();
    }
  };

  const resolveAuthErrorHint = (errorMessage: string): string | undefined => {
    if (!localMode || !isAuthErrorMessage(errorMessage)) {
      return undefined;
    }
    const provider = state.sessionInfo.modelProvider?.trim();
    const failoverReason = classifyFailoverReasonCore(errorMessage, { provider });
    if (failoverReason === "billing" || failoverReason === "rate_limit") {
      return undefined;
    }
    return provider
      ? `auth or provider access failed for ${resolveProviderDisplayName(provider)}. Run /auth ${provider} to refresh credentials; if you already re-authed, switch models/providers because this account may still be blocked for inference.`
      : "auth or provider access failed for the current provider. Run /auth to refresh credentials; if you already re-authed, switch models/providers because this account may still be blocked for inference.";
  };

  const applyFallbackStepModelUpdate = (event: AgentEvent): boolean => {
    const data = event.data ?? {};
    if (event.stream !== "lifecycle" || formatPrimitiveString(data.phase, "") !== "fallback_step") {
      return false;
    }
    const modelRef = formatPrimitiveString(data.fallbackStepToModel).trim();
    const separator = modelRef.indexOf("/");
    if (separator <= 0 || separator >= modelRef.length - 1) {
      return false;
    }
    const provider = modelRef.slice(0, separator).trim();
    const model = modelRef.slice(separator + 1).trim();
    if (!provider || !model) {
      return false;
    }
    state.sessionInfo.modelProvider = provider;
    state.sessionInfo.model = model;
    return true;
  };

  const acknowledgeChatRun = (runId: string, options?: { protectStream?: boolean }) => {
    if (reconnectPendingRunId === runId) {
      reconnectPendingRunId = null;
    }
    clearPendingTerminalLifecycleError(runId);
    chatLog.dismissPendingSystem(runId);
    runCoordinator.noteSessionRun(runId, options);
    clearPendingSubmitDraft(state, runId);
  };

  const promoteMostRecentSessionRun = (): boolean => {
    if (state.activeChatRunId) {
      return false;
    }
    const nextRunId = runCoordinator.resolveMostRecentPromotableRun();
    if (!nextRunId) {
      return false;
    }
    state.activeChatRunId = nextRunId;
    clearStreamingWatchdog();
    setActivityStatus("running");
    armStreamingWatchdog(nextRunId);
    return true;
  };

  const clearStaleStreamingIfNoTrackedRunRemains = (event?: SessionChangedEvent) => {
    const authoritativeIdle =
      Array.isArray(event?.activeRunIds) &&
      event.activeRunIds.length === 0 &&
      matchesSelectedTuiSession(state, event, { requireAliasOwnership: true }) &&
      (typeof event.sessionId !== "string" ||
        !state.currentSessionId ||
        event.sessionId === state.currentSessionId);
    if (
      (event && !authoritativeIdle) ||
      (!event && (state.activityStatus !== "streaming" || sessionRuns.size > 0))
    ) {
      return;
    }
    if (authoritativeIdle) {
      for (const runId of sessionRuns.keys()) {
        runCoordinator.dropSessionRun(runId);
      }
      if (state.activeChatRunId) {
        chatLog.dismissPendingSystem(state.activeChatRunId);
      }
      reconnectPendingRunId = null;
    }
    state.activeChatRunId = null;
    if (!hasPendingSubmit(state) && state.activityStatus !== LOCAL_MODEL_CANCELLATION_NOTICE) {
      state.activityStatus = "idle";
    }
    setActivityStatus(state.activityStatus);
    clearStreamingWatchdog();
    flushPendingHistoryRefreshIfIdle();
  };

  const reconnectStreamingWatchdog = (runOutcome?: TuiHistoryRunOutcome) => {
    clearStreamingWatchdog();
    const activeRunId = state.activeChatRunId;
    if (!activeRunId) {
      reconnectPendingRunId = null;
      clearStaleStreamingIfNoTrackedRunRemains();
      return;
    }
    if (runOutcome && runOutcome.state !== "active") {
      const saved = chatLog.showFailureHint?.(activeRunId);
      if (runOutcome.state === "failed") {
        runCoordinator.notePersistedRun(activeRunId);
        renderTerminalRunError({
          runId: activeRunId,
          errorMessage: saved ? undefined : runOutcome.errorMessage,
        });
        return;
      }
      if (runOutcome.state === "interrupted" && !saved) {
        chatLog.addSystem("run aborted");
        liveTerminalErrorMessages.set(activeRunId, "run aborted");
      }
      runCoordinator.notePersistedRun(activeRunId);
      clearPendingTerminalLifecycleError(activeRunId);
      finalizeRun({
        runId: activeRunId,
        wasActiveRun: true,
        status: "idle",
        runOutcome: runOutcome.state === "completed" ? "completed" : "aborted",
        displayedFinal: runOutcome.state === "interrupted",
      });
      return;
    }
    reconnectPendingRunId = activeRunId;
    setActivityStatus("streaming");
    armStreamingWatchdog(activeRunId);
  };

  const settleRunActivity = (
    params: {
      runId: string;
      wasActiveRun: boolean;
      status: "idle" | "aborted" | "error";
      runOutcome?: TuiRunOutcome;
      firstEventFinal?: boolean;
      localModelMayStillBeFinishing?: boolean;
    },
    reconcileIdle: boolean,
  ) => {
    if (state.activeChatRunId === params.runId) {
      state.activeChatRunId = null;
    }
    const promotedRemainingRun = promoteMostRecentSessionRun();
    flushPendingHistoryRefreshIfIdle();
    if (!promotedRemainingRun) {
      if (params.wasActiveRun) {
        clearCancellationNotice();
        if (params.runOutcome === "completed" && hasPendingSubmit(state)) {
          setActivityStatus(state.pendingSubmit?.phase === "sending" ? "sending" : "waiting");
        } else if (params.firstEventFinal && params.runOutcome === "completed") {
          setActivityStatus("idle", "completed", "first-event-final");
        } else if (params.runOutcome) {
          setActivityStatus(params.status, params.runOutcome);
        } else {
          setActivityStatus(params.status);
        }
        clearStreamingWatchdog();
        if (params.localModelMayStillBeFinishing && !hasPendingSubmit(state)) {
          const noticeSessionKey = state.currentSessionKey;
          setActivityStatus(LOCAL_MODEL_CANCELLATION_NOTICE);
          cancellationNoticeTimer = setTimeout(() => {
            cancellationNoticeTimer = undefined;
            if (
              state.currentSessionKey === noticeSessionKey &&
              !state.activeChatRunId &&
              !hasPendingSubmit(state) &&
              state.activityStatus === LOCAL_MODEL_CANCELLATION_NOTICE
            ) {
              setActivityStatus("aborted");
              tui.requestRender();
            }
          }, 5_000);
          cancellationNoticeTimer.unref?.();
        }
      } else {
        if (streamingWatchdogRunId === params.runId) {
          clearStreamingWatchdog();
        }
        if (reconcileIdle) {
          clearStaleStreamingIfNoTrackedRunRemains();
        }
      }
    }
    void refreshSessionInfo?.();
  };

  const finalizeRun = (params: {
    runId: string;
    wasActiveRun: boolean;
    status: "idle" | "error";
    runOutcome?: TuiRunOutcome;
    firstEventFinal?: boolean;
    displayedFinal?: boolean;
    reconcileIdle?: boolean;
  }) => {
    runCoordinator.noteFinalizedRun(params.runId, { displayedFinal: params.displayedFinal });
    settleRunActivity(params, params.reconcileIdle !== false);
  };

  const terminateRun = (params: {
    runId: string;
    wasActiveRun: boolean;
    status: "aborted" | "error";
    localModelMayStillBeFinishing?: boolean;
  }) => {
    runCoordinator.noteCompletedRun(params.runId);
    runCoordinator.dropSessionRun(params.runId);
    settleRunActivity(params, false);
  };

  const hasConcurrentActiveRun = (runId: string) => {
    const activeRunId = state.activeChatRunId;
    return Boolean(activeRunId && activeRunId !== runId);
  };

  const maybeRefreshHistoryForRun = (
    runId: string,
    options?: {
      allowLocalWithoutDisplayableFinal?: boolean;
      hasDisplayableFinal?: boolean;
      wasPendingChatRun?: boolean;
    },
  ) => {
    const isPendingChatRun =
      options?.wasPendingChatRun === true || getPendingSubmitAcceptedRunId(state) === runId;
    const isLocalRun = isLocalRunId?.(runId) ?? false;
    if (isLocalRun) {
      forgetLocalRunId?.(runId);
      if (!options?.allowLocalWithoutDisplayableFinal) {
        return;
      }
      if (state.activeChatRunId && state.activeChatRunId !== runId) {
        runCoordinator.pendingHistoryRefresh = true;
        return;
      }
    }
    if (!isPendingChatRun && hasPendingSubmit(state)) {
      runCoordinator.pendingHistoryRefresh = true;
      return;
    }
    if (options?.hasDisplayableFinal || hasConcurrentActiveRun(runId)) {
      return;
    }
    runCoordinator.pendingHistoryRefresh = false;
    void runCoordinator.queueHistoryReload();
  };

  const renderTerminalRunError = (params: {
    runId: string;
    errorMessage: string | undefined;
    requireActiveOrPending?: boolean;
  }): boolean => {
    const { runId, errorMessage } = params;
    const wasActiveRun = state.activeChatRunId === runId;
    if (
      params.requireActiveOrPending &&
      !wasActiveRun &&
      getPendingSubmitAcceptedRunId(state) !== runId
    ) {
      return false;
    }
    chatLog.dismissPendingSystem(runId);
    chatLog.finishAssistant?.(runId);
    if (errorMessage !== undefined) {
      const renderedError = formatRawAssistantErrorForUi(errorMessage);
      const displayMessage = resolveAuthErrorHint(errorMessage) ?? `run error: ${renderedError}`;
      liveTerminalErrorMessages.set(runId, displayMessage);
      if (!chatLog.showFailureHint?.(runId, displayMessage)) {
        chatLog.addSystem(displayMessage);
      }
    }
    runCoordinator.noteFinalizedRun(runId, { displayedFinal: true });
    settleRunActivity({ runId, wasActiveRun, status: "error" }, false);
    maybeRefreshHistoryForRun(runId, { hasDisplayableFinal: true });
    return true;
  };

  const scheduleTerminalLifecycleError = (runId: string, errorMessage: string) => {
    clearPendingTerminalLifecycleError(runId);
    const timer = setTimeout(
      () => {
        pendingTerminalLifecycleErrors.delete(runId);
        if (renderTerminalRunError({ runId, errorMessage, requireActiveOrPending: true })) {
          tui.requestRender(true);
        }
      },
      resolveTimeoutMs("tui.lifecycle-error-retry-grace", LIFECYCLE_ERROR_RETRY_GRACE_MS),
    );
    timer.unref?.();
    pendingTerminalLifecycleErrors.set(runId, timer);
  };

  return {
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
    pauseStreamingWatchdog: clearStreamingWatchdog,
    reconnectStreamingWatchdog,
    renderTerminalRunError,
    scheduleTerminalLifecycleError,
    syncSessionKey,
    terminateRun,
  };
}
