import {
  createAgentHarnessAttemptDeadlineController,
  type AgentHarnessAttemptTimeout,
} from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  embeddedAgentLog,
  isAgentRunResumableRestartAbortReason,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { createAgentHarnessToolExecutionRegistry } from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import { emitTrustedDiagnosticEvent } from "openclaw/plugin-sdk/diagnostic-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  closeCodexStartupClientBestEffort,
  interruptCodexTurnAndWaitBestEffort,
} from "./attempt-client-cleanup.js";
import { createCodexSteeringQueue } from "./attempt-steering.js";
import type { AttemptSettlementWarning } from "./attempt-terminal.js";
import { TURN_TERMINAL_SETTLEMENT_TIMEOUT_MS } from "./attempt-timeouts.js";
import type { CodexDynamicToolRuntimeResponse } from "./dynamic-tool-response-state.js";
import {
  resolveCodexNativeHookRelayTtlMs,
  CODEX_NATIVE_HOOK_RELAY_TTL_GRACE_MS,
} from "./native-hook-relay.js";
import type { CodexServerNotification, CodexDynamicToolCallParams } from "./protocol.js";
import type { StartedCodexAttemptResources } from "./run-attempt-start.js";
import { createCodexUserInputBridge } from "./user-input-bridge.js";
import type { createWorkspaceSandboxWarning } from "./workspace-sandbox-warning.js";

const CODEX_NATIVE_HOOK_RELAY_RENEW_INTERVAL_MS = 60_000;

class CodexAttemptState {
  workspaceSandboxWarning?: ReturnType<typeof createWorkspaceSandboxWarning>;
  latestStartupErrorNotification?: CodexServerNotification;
  rateLimitsRevisionBeforeLastTurnStart?: number;
  completed = false;
  abortCleanup = Promise.resolve();
  nativeCancellationConfirmed = false;
  pluginRuntimeRefreshStop?: Promise<void>;
  // Only completed native cleanup can advance this state to confirmed.
  permissionChangeRestart?: "requested" | "confirmed";
  localCompletionRequested = false;
  terminalTurnNotificationQueued = false;
  // App-server collapses user interrupts and replacements to "interrupted";
  // this marker remains the user-interrupt hint until Codex exposes abortReason.
  sawCodexInterruptMarker = false;
  timeout?: AgentHarnessAttemptTimeout;
  // Only the correlated completed-answer deadline fills this slot.
  settlementWarning?: AttemptSettlementWarning;
  // Finalization fills this slot while its transcript mirror is pending.
  pendingSettlementStage?: string;
  readRetainedNativeCommands?: () => ReadonlyMap<string, string>;
  clientClosedPromptError?: string;
  clientClosedDiagnostic?: string;
  clientClosedAbort = false;
  shouldDelayNativeHookRelayUnregister = false;
  lifecycleStarted = false;
  lifecycleTerminalEmitted = false;
  nativeHookRelayLastRenewedAt = 0;
  activeAppServerTurnRequests = 0;
  // A stopping Gateway ends its own waits (a pending approval is declined) before it aborts runs.
  turnRequestEndedAtGatewayStop = false;
  activeLocalProjections = 0;
  projectionClosed = false;
  pendingTerminalDynamicToolRelease?: {
    call: CodexDynamicToolCallParams;
    response: CodexDynamicToolRuntimeResponse;
    durationMs: number;
  };
  terminalDynamicToolReleaseCheckScheduled = false;
  currentTurnHadNonTerminalDynamicToolResult = false;
}

/**
 * A Gateway stop leaves a resumable turn in an app-server it did not start running, as a
 * crash does; the next Gateway's restart input waits for it. Open requests to it end, and
 * so do commands the Gateway admits itself, so such a turn is interrupted as before. The
 * stop ends its own waits before it aborts runs, so a request it ended still counts.
 */
export function keepsCodexTurnAtGatewayStop(turn: {
  abortReason: unknown;
  transport: string;
  workerHostedCloud?: boolean;
  requiresProcessAdmission?: boolean;
  openTurnRequests: number;
  turnRequestEndedAtGatewayStop?: boolean;
}): boolean {
  return (
    isAgentRunResumableRestartAbortReason(turn.abortReason) &&
    turn.transport !== "stdio" &&
    !turn.workerHostedCloud &&
    !turn.requiresProcessAdmission &&
    turn.openTurnRequests === 0 &&
    !turn.turnRequestEndedAtGatewayStop
  );
}

export function createCodexAttemptTurnState(resources: StartedCodexAttemptResources) {
  const {
    prompt,
    state: resourceState,
    projectorRef,
    trajectoryRecorder,
    startupTimeoutMs,
  } = resources;
  const { connection } = prompt.context.runtime;
  const { params, options, runAbortController } = connection;
  const state = new CodexAttemptState();
  const { promise: completion, resolve: resolveCompletion } = createDeferred<void>();
  const settlementExpired = createDeferred<void>();
  const pendingOpenClawDynamicToolCompletionIds = new Set<string>();
  // One execution promise per call id prevents duplicate delivery from
  // repeating non-idempotent computer input while the attempt remains active.
  const openClawDynamicToolExecutions = createAgentHarnessToolExecutionRegistry<
    Pick<CodexDynamicToolCallParams, "threadId" | "turnId" | "callId">,
    CodexDynamicToolRuntimeResponse
  >((call) => [call.threadId, call.turnId, call.callId]);
  const activeTurnItemIds = new Set<string>();
  const turnIdRef: { current?: string } = {};
  const userInputBridgeRef: { current?: ReturnType<typeof createCodexUserInputBridge> } = {};
  const steeringQueueRef: { current?: ReturnType<typeof createCodexSteeringQueue> } = {};
  const completeTurn = () => {
    if (state.completed) {
      return;
    }
    state.completed = true;
    steeringQueueRef.current?.cancel();
    deadlines.beginSettlement(Date.now());
    resolveCompletion();
  };
  const keepResumableRemoteTurn = (interrupt: () => void) => () => {
    if (
      keepsCodexTurnAtGatewayStop({
        abortReason: runAbortController.signal.reason,
        transport: connection.appServer.start.transport,
        workerHostedCloud: connection.workerHostedCloud,
        requiresProcessAdmission: resources.nativeProcessAuthority?.requiresProcessAdmission,
        openTurnRequests: state.activeAppServerTurnRequests,
        turnRequestEndedAtGatewayStop: state.turnRequestEndedAtGatewayStop,
      })
    ) {
      completeTurn();
    } else {
      interrupt();
    }
  };
  const interruptTurn = async (
    turnId: string,
    completionOptions?: { locallyCompleted?: boolean },
  ) => {
    if (completionOptions?.locallyCompleted) {
      state.localCompletionRequested = true;
    }
    const completed = await interruptCodexTurnAndWaitBestEffort(resourceState.client, {
      threadId: resourceState.thread.threadId,
      turnId,
    });
    if (!completed) {
      await closeCodexStartupClientBestEffort(resourceState.client);
    } else if (turnId) {
      state.nativeCancellationConfirmed = true;
    }
    return completed;
  };
  let pendingNativeHookRenewal: Promise<void> | undefined;
  const renewNativeHookRelayForTurnProgress = () => {
    if (
      !resourceState.nativeHookRelay ||
      options.nativeHookRelay?.ttlMs !== undefined ||
      pendingNativeHookRenewal
    ) {
      return;
    }
    const now = Date.now();
    const renewsRecently =
      now - state.nativeHookRelayLastRenewedAt < CODEX_NATIVE_HOOK_RELAY_RENEW_INTERVAL_MS;
    const expiresSoon =
      now >= resourceState.nativeHookRelay.expiresAtMs - CODEX_NATIVE_HOOK_RELAY_TTL_GRACE_MS;
    if (renewsRecently && !expiresSoon) {
      return;
    }
    const relay = resourceState.nativeHookRelay;
    relay.renew(
      resolveCodexNativeHookRelayTtlMs({
        explicitTtlMs: undefined,
        attemptTimeoutMs: params.timeoutMs,
        startupTimeoutMs,
        turnStartTimeoutMs: params.timeoutMs,
      }),
    );
    pendingNativeHookRenewal = relay.drain();
    void pendingNativeHookRenewal.then(
      () => {
        pendingNativeHookRenewal = undefined;
        if (resourceState.nativeHookRelay === relay) {
          state.nativeHookRelayLastRenewedAt = now;
        }
      },
      (error: unknown) => {
        pendingNativeHookRenewal = undefined;
        embeddedAgentLog.debug("native hook relay renewal did not drain", { error });
      },
    );
  };
  const noteProgress = (reason: string) => {
    if (state.completed || state.projectionClosed || runAbortController.signal.aborted) {
      return;
    }
    renewNativeHookRelayForTurnProgress();
    params.onRunProgress?.({
      reason,
      provider: params.provider,
      model: params.modelId,
      backend: "codex-app-server",
    });
    emitTrustedDiagnosticEvent({
      type: "run.progress",
      runId: params.runId,
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      reason: `codex_app_server:${reason}`,
    });
  };
  const deadlines = createAgentHarnessAttemptDeadlineController({
    startedAtMs: connection.attemptStartedAt,
    startedAtMonotonicMs: connection.attemptStartedAtMonotonicMs,
    timeoutMs: params.timeoutMs,
    settlementTimeoutMs: TURN_TERMINAL_SETTLEMENT_TIMEOUT_MS,
    signal: runAbortController.signal,
    onDeadlineChanged: params.onAttemptDeadlineChanged,
    onTimeout: (timeout) => {
      const pendingStage =
        state.pendingSettlementStage ??
        projectorRef.current?.settlement.pendingStage ??
        "notification_queue";
      if (
        timeout.kind === "settlement" &&
        projectorRef.current?.recoverCompletedAnswer(
          prompt.context.attemptTools.toolBridge.telemetry,
          { readRetainedNativeCommands: state.readRetainedNativeCommands },
        )
      ) {
        state.settlementWarning = {
          pendingStage,
          elapsedMs: timeout.elapsedMs,
          timeoutMs: timeout.timeoutMs,
        };
        state.projectionClosed = true;
        trajectoryRecorder?.recordEvent("turn.settlement_warning", {
          threadId: resourceState.thread.threadId,
          turnId: turnIdRef.current,
          ...state.settlementWarning,
        });
        embeddedAgentLog.warn(
          "codex app-server retaining completed answer after settlement expiry",
          state.settlementWarning,
        );
        completeTurn();
        settlementExpired.resolve();
        return;
      }
      state.timeout = timeout;
      projectorRef.current?.markTimedOut();
      const error = new Error(
        timeout.kind === "execution"
          ? "codex app-server execution budget timed out"
          : "codex app-server terminal settlement timed out",
      );
      const fields = {
        threadId: resourceState.thread.threadId,
        turnId: turnIdRef.current,
        ...timeout,
        pendingStage,
      };
      trajectoryRecorder?.recordEvent(`turn.${timeout.kind}_timeout`, fields);
      embeddedAgentLog.warn(error.message, fields);
      params.onAttemptTimeout?.(error);
      runAbortController.abort(error);
    },
  });
  return {
    state,
    completion,
    settlementExpired: settlementExpired.promise,
    pendingOpenClawDynamicToolCompletionIds,
    openClawDynamicToolExecutions,
    activeTurnItemIds,
    turnIdRef,
    userInputBridgeRef,
    steeringQueueRef,
    completeTurn,
    interruptTurn,
    keepResumableRemoteTurn,
    noteProgress,
    deadlines,
  };
}

export type CodexAttemptTurnState = ReturnType<typeof createCodexAttemptTurnState>;
