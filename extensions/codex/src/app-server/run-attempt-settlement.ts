import { addAbortListener } from "node:events";
import { embeddedAgentLog, formatErrorMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { TURN_FINALIZE_DRAIN_ABORT_GRACE_MS } from "./attempt-timeouts.js";
import { readCodexNativeModelContext } from "./native-model-context.js";
import { readCodexRetainedBackgroundCommands } from "./native-process-authority.js";
import type { CodexAttemptActiveTurn } from "./run-attempt-active-turn.js";
import type { CodexAttemptNotificationController } from "./run-attempt-notification-controller.js";
import type { StartedCodexAttemptResources } from "./run-attempt-start.js";
import type { CodexAttemptTurnState } from "./run-attempt-turn-state.js";

export async function beginCodexAttemptSettlement(
  resources: StartedCodexAttemptResources,
  turnRuntime: CodexAttemptTurnState,
  notifications: CodexAttemptNotificationController,
  activeTurn: CodexAttemptActiveTurn,
) {
  const { state: resourceState } = resources;
  const { connection } = resources.prompt.context.runtime;
  const { params, runAbortController, appServer } = connection;
  const { toolBridge } = resources.prompt.context.attemptTools;
  const { state, deadlines, settlementExpired } = turnRuntime;
  const { drainNotificationQueue } = notifications;
  const { activeProjector, activeTurnId } = activeTurn;
  const drainGraceElapsed = createDeferred<void>();
  let settlementPhase: "active" | "expired" | "closed" = "active";
  let drainGraceTimer: ReturnType<typeof setTimeout> | undefined;
  const nativeModelContextRead = new AbortController();
  if (!runAbortController.signal.aborted) {
    void readCodexNativeModelContext(resources, nativeModelContextRead.signal).then((context) => {
      if (context && settlementPhase === "active") {
        resources.prompt.setNativeModelContext(context);
      }
    });
  }
  const beginDrainGrace = () => {
    if (settlementPhase !== "active" || drainGraceTimer) {
      return;
    }
    drainGraceTimer = setTimeout(
      () => {
        settlementPhase = "expired";
        resourceState.nativeSettlementExpired = true;
        nativeModelContextRead.abort();
        drainGraceElapsed.resolve();
      },
      resolveTimeoutMs(
        "plugin.codex.turn.settlement-abort-grace",
        TURN_FINALIZE_DRAIN_ABORT_GRACE_MS,
        params.config,
      ),
    );
    drainGraceTimer.unref?.();
  };
  const abortListener = addAbortListener(runAbortController.signal, () => {
    void state.abortCleanup.then(beginDrainGrace, beginDrainGrace);
  });
  const closeProjection = () => {
    state.projectionClosed = true;
    return activeProjector.closeProjection();
  };
  const closeSettlement = () => {
    if (settlementPhase === "closed") {
      return;
    }
    settlementPhase = "closed";
    nativeModelContextRead.abort();
    abortListener[Symbol.dispose]();
    clearTimeout(drainGraceTimer);
    deadlines.dispose();
  };
  if (state.pluginRuntimeRefreshStop) {
    await state.pluginRuntimeRefreshStop.catch(() => undefined);
  }
  let readRetainedNativeCommands: (() => ReadonlyMap<string, string>) | undefined;
  const settlement = drainNotificationQueue().then(async () => {
    const commands = activeProjector.getPendingNativeCommands();
    if (commands.size > 0 && !params.oneShotCliRun && !state.pluginRuntimeRefreshStop) {
      try {
        const readCurrent = await readCodexRetainedBackgroundCommands({
          client: resourceState.client,
          threadId: resourceState.thread.threadId,
          turnId: activeTurnId,
          commands,
          authority: resources.nativeProcessAuthority,
          assertCurrent: connection.assertCurrent,
          signal: runAbortController.signal,
          timeoutMs: appServer.requestTimeoutMs,
        });
        readRetainedNativeCommands = () => {
          try {
            return readCurrent();
          } catch {
            return new Map();
          }
        };
        state.readRetainedNativeCommands = readRetainedNativeCommands;
      } catch (error) {
        embeddedAgentLog.debug("could not confirm retained native commands", {
          threadId: resourceState.thread.threadId,
          error: formatErrorMessage(error),
        });
      }
      await drainNotificationQueue();
    }
    const { pendingOpenClawDynamicToolCompletionIds, openClawDynamicToolExecutions } = turnRuntime;
    if (
      activeProjector.settlement.terminalReceipt?.status === "completed" &&
      pendingOpenClawDynamicToolCompletionIds.size > 0 &&
      !runAbortController.signal.aborted
    ) {
      await Promise.allSettled(
        Array.from(pendingOpenClawDynamicToolCompletionIds, (callId) =>
          openClawDynamicToolExecutions.get({
            threadId: resourceState.thread.threadId,
            turnId: activeTurnId,
            callId,
          }),
        ).filter((execution) => execution !== undefined),
      );
    }
    activeProjector.prepareTerminalToolResultCheckpoint(toolBridge.telemetry, {
      readRetainedNativeCommands: () => readRetainedNativeCommands?.() ?? new Map(),
    });
    await closeProjection();
    await activeProjector.settlement.drain();
  });
  const degradedSettlement = settlementExpired.then(() => {
    beginDrainGrace();
  });
  return {
    settlement,
    degradedSettlement,
    drainGraceElapsed,
    closeProjection,
    closeSettlement,
    isActive: () => settlementPhase === "active",
    readRetainedNativeCommands: () => readRetainedNativeCommands?.() ?? new Map<string, string>(),
  };
}
