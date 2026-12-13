import { isDeepStrictEqual } from "node:util";
import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import { acknowledgeInternalToolResult } from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import {
  isCodexTurnAbortMarkerNotification,
  completePendingOpenClawDynamicToolNotification,
  isRawFunctionToolOutputCompletionNotification,
  readCodexNotificationItem,
  readRawResponseToolCallId,
  updateActiveTurnItemIds,
} from "./attempt-notifications.js";
import { emitCodexAgentEvent } from "./event-projector-events.js";
import type { CodexPreparedServerNotification } from "./protocol.js";
import type { CodexAttemptLifecycleController } from "./run-attempt-lifecycle-controller.js";
import type { StartedCodexAttemptResources } from "./run-attempt-start.js";
import type { CodexAttemptTurnState } from "./run-attempt-turn-state.js";
import { sandboxExecServerRegistry } from "./sandbox-exec-server-registry.js";
import { projectCodexSessionWarning } from "./session-warnings.js";
import { waitForPromiseOrAbort } from "./timeout.js";
import { CODEX_APP_SERVER_NATIVE_TURN_WAIT_TIMEOUT_MS } from "./turn-router.js";
import type { CodexThreadRouteScope } from "./turn-router.js";

export function createCodexAttemptNotificationController(
  resources: StartedCodexAttemptResources,
  turnRuntime: CodexAttemptTurnState,
  lifecycle: CodexAttemptLifecycleController,
) {
  const { prompt, state: resourceState, projectorRef } = resources;
  const { context, turnState } = prompt;
  const { attemptTools, runtime } = context;
  const { appServer, runAbortController, sandbox } = runtime.connection;
  let instructionReads: Set<string | null> | undefined;
  const { allocateCodexToolOutcomeOrdinal } = attemptTools;
  const {
    state,
    turnIdRef,
    steeringQueueRef,
    activeTurnItemIds,
    pendingOpenClawDynamicToolCompletionIds,
    openClawDynamicToolExecutions,
    completeTurn,
    noteProgress,
    deadlines,
  } = turnRuntime;
  const {
    recordModelResponseNotification,
    scheduleTerminalDynamicToolReleaseCheck,
    reportExecutionNotification,
    maybeAnnounceFastModeAutoOff,
  } = lifecycle;
  const pendingNativeCommandItems = new Set<string>();
  let nativeItemsCompletion: ReturnType<typeof createDeferred<void>> | undefined;
  const waitForNativeTerminalItems = async (signal: AbortSignal) => {
    // Exited commands disappear from native inventory before their final item arrives.
    // Receipt-owned command facts exclude older turns and withheld dynamic replies.
    if (pendingNativeCommandItems.size === 0) {
      return;
    }
    const completion = (nativeItemsCompletion ??= createDeferred<void>());
    if (!(await waitForPromiseOrAbort(completion.promise, signal))) {
      signal.throwIfAborted();
    }
  };
  const handleNotification = async (notification: CodexPreparedServerNotification) => {
    if (state.projectionClosed) {
      return;
    }
    const projector = projectorRef.current;
    const turnId = turnIdRef.current;
    if (!projector || !turnId) {
      if (notification.method === "error") {
        state.latestStartupErrorNotification = notification;
      }
      return;
    }
    const isCurrentTurn =
      notification.threadId === resourceState.thread.threadId && notification.turnId === turnId;
    const completedTurn = isCurrentTurn ? notification.completedTurn : undefined;
    if (
      (state.timeout || state.localCompletionRequested) &&
      completedTurn?.status === "interrupted"
    ) {
      // Cleanup's interrupt confirms stop; it cannot replace the result or
      // usage already owned by an execution deadline or terminal tool.
      completeTurn();
      return;
    }
    state.activeLocalProjections += 1;
    try {
      if (isCurrentTurn) {
        updateActiveTurnItemIds(notification, activeTurnItemIds);
        noteProgress(`notification:${notification.method}`);
        reportExecutionNotification(notification);
        completePendingOpenClawDynamicToolNotification(
          notification,
          pendingOpenClawDynamicToolCompletionIds,
        );
        if (notification.method === "item/completed") {
          if (activeTurnItemIds.size === 0) {
            scheduleTerminalDynamicToolReleaseCheck();
          }
          const item = readCodexNotificationItem(notification.params);
          if (item?.type === "dynamicToolCall") {
            const response = await openClawDynamicToolExecutions.get({
              threadId: resourceState.thread.threadId,
              turnId,
              callId: item.id,
            });
            // Codex emits these fields after accepting the response; decode failures
            // instead complete with a replacement error. A pipe write is not acceptance.
            if (
              response &&
              !state.projectionClosed &&
              !runAbortController.signal.aborted &&
              turnIdRef.current === turnId &&
              item.success === response.success &&
              isDeepStrictEqual(item.contentItems, response.contentItems)
            ) {
              acknowledgeInternalToolResult(response);
            }
          }
          if (item?.type === "userMessage" && typeof item.clientId === "string") {
            if (steeringQueueRef.current?.confirmConsumed(item.clientId)) {
              // A confirmed steer starts a new input's answer. Historical send
              // receipts remain intact; only the current answer's suppression ends.
              attemptTools.toolBridge.telemetry.finalSourceReplyDelivered = undefined;
            }
          }
        }
        if (
          isCodexTurnAbortMarkerNotification(notification, {
            currentPromptText: turnState.codexTurnPromptText,
          })
        ) {
          state.sawCodexInterruptMarker = true;
        }
      }
      if (notification.method === "warning" || notification.method === "configWarning") {
        const { params, sessionAgentId, assertCurrent } = runtime.connection;
        await projectCodexSessionWarning({
          session: {
            agentId: sessionAgentId,
            sessionId: params.sessionId,
            sessionKey: params.sessionTarget?.sessionKey ?? params.sessionKey,
            storePath:
              params.sessionTarget?.storePath ??
              resolveStorePath(params.config?.session?.store, { agentId: sessionAgentId }),
            expectedLifecycleRevision: params.sessionTarget?.expectedLifecycleRevision,
          },
          threadId: resourceState.thread.threadId,
          notification,
          assertCurrent,
          project: async () => {
            if (
              state.projectionClosed ||
              projectorRef.current !== projector ||
              turnIdRef.current !== turnId
            ) {
              return false;
            }
            await projector.handleNotification(notification);
            return true;
          },
        });
      } else {
        await projector.handleNotification(notification);
      }
      if (isCurrentTurn && state.workspaceSandboxWarning && !state.projectionClosed) {
        const check = state.workspaceSandboxWarning(notification, projector.rawToolName);
        const message = check && (await check);
        if (message && !state.projectionClosed && !runAbortController.signal.aborted) {
          emitCodexAgentEvent(runtime.connection.params, {
            stream: "notice",
            data: { phase: "warning", message },
          });
        }
      }
      if (
        isCurrentTurn &&
        activeTurnItemIds.size === 0 &&
        isRawFunctionToolOutputCompletionNotification(notification)
      ) {
        await maybeAnnounceFastModeAutoOff();
      }
    } catch (error) {
      embeddedAgentLog.debug("codex app-server projector notification threw", {
        method: notification.method,
        error,
      });
    } finally {
      state.activeLocalProjections -= 1;
      if (isCurrentTurn && notification.method === "item/completed") {
        const item = readCodexNotificationItem(notification.params);
        if (item?.type === "commandExecution") {
          pendingNativeCommandItems.delete(item.id);
        }
      }
      if (pendingNativeCommandItems.size === 0) {
        nativeItemsCompletion?.resolve();
        nativeItemsCompletion = undefined;
      }
      if (completedTurn) {
        // App-server collapses abort reasons; the marker preserves explicit
        // native user interruption without treating marker text as terminal.
        if (completedTurn.status === "interrupted" && state.sawCodexInterruptMarker) {
          projector.markAborted();
        }
        completeTurn();
      }
    }
  };
  const waitForActiveNativeTurnCompletion = async () => {
    const route = resourceState.turnRoute;
    const activeNativeTurnId =
      resourceState.thread.lifecycle.activeTurnIds?.at(-1) ?? route?.observedNativeTurnId;
    if (!route || !activeNativeTurnId) {
      return false;
    }
    const watch = resourceState.turnRouter.watchNativeTurnCompletion({
      threadId: route.threadId,
      turnId: activeNativeTurnId,
      timeoutMs: Math.min(appServer.requestTimeoutMs, CODEX_APP_SERVER_NATIVE_TURN_WAIT_TIMEOUT_MS),
      signal: runAbortController.signal,
    });
    try {
      return await watch.completion;
    } finally {
      watch.cancel();
    }
  };
  const noteNotificationReceived = (
    notification: CodexPreparedServerNotification,
    scope: CodexThreadRouteScope,
    receivedAtMs: number,
  ) => {
    const projector = projectorRef.current;
    const turnId = turnIdRef.current;
    if (!projector || !turnId || state.projectionClosed) {
      return;
    }
    projector.recordMcpToolCallReceipt(notification);
    const completedTurn = scope.turnId === turnId ? notification.completedTurn : undefined;
    if (completedTurn) {
      projector.settlement.terminalReceipt = completedTurn;
      state.terminalTurnNotificationQueued = true;
      steeringQueueRef.current?.sealAdmission();
      deadlines.beginSettlement(receivedAtMs);
    }
    if (scope.turnId === turnId) {
      // Admission observes receipts before queued projection or concurrent tool responses.
      recordModelResponseNotification(notification);
      const modelToolCallId = readRawResponseToolCallId(notification);
      if (modelToolCallId) {
        allocateCodexToolOutcomeOrdinal?.(modelToolCallId);
      }
      const nativeItem = readCodexNotificationItem(notification.params);
      const resumeSources =
        resourceState.sandboxExecEnvironment &&
        resourceState.thread.lifecycle.resumeInstructionSources;
      if (sandbox && resumeSources) {
        const pending = sandboxExecServerRegistry.instructionReads;
        if (notification.method === "turn/started") {
          instructionReads = new Set();
          pending.set(sandbox, instructionReads);
        } else if (instructionReads && (notification.method === "item/started" || completedTurn)) {
          if (pending.get(sandbox) === instructionReads) {
            pending.delete(sandbox);
            const [read] = instructionReads;
            if (nativeItem?.type === "userMessage" && read !== undefined) {
              resourceState.thread.preparedInstructionSources =
                read && instructionReads.size === 1 && resumeSources.includes(read)
                  ? resumeSources.length === 1
                    ? resumeSources
                    : { observedPaths: [read] }
                  : [];
              prompt.adoptThreadBaseInstructions(resourceState.thread);
            }
          }
          instructionReads = undefined;
        }
      }
      if (notification.method === "item/started" && nativeItem?.type === "commandExecution") {
        pendingNativeCommandItems.add(nativeItem.id);
      }
      if (nativeItem?.type === "webSearch") {
        // Native result provenance must survive an abandoned transcript projection.
        projector.settlement.turnTainted ||= notification.method === "item/completed";
        projector.recordNativeToolOutcome(nativeItem);
      }
    }
  };
  const drainNotificationQueue = async () => {
    await resourceState.turnRoute?.drain();
  };
  return {
    waitForActiveNativeTurnCompletion,
    waitForNativeTerminalItems,
    noteNotificationReceived,
    enqueueNotification: handleNotification,
    drainNotificationQueue,
  };
}

export type CodexAttemptNotificationController = ReturnType<
  typeof createCodexAttemptNotificationController
>;
