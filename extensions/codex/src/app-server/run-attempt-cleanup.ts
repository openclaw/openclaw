import { clearActiveEmbeddedRun } from "openclaw/plugin-sdk/agent-harness-runtime";
import { isIncognitoSessionKey } from "openclaw/plugin-sdk/session-key-runtime";
import { terminateCodexBackgroundTerminals } from "./attempt-client-cleanup.js";
import { scheduleCodexNativeHookRelayUnregister } from "./native-hook-relay.js";
import type { CodexAttemptActiveTurn } from "./run-attempt-active-turn.js";
import type { CodexAttemptLifecycleController } from "./run-attempt-lifecycle-controller.js";
import type { StartedCodexAttemptResources } from "./run-attempt-start.js";
import type { prepareCodexAttemptTurnRequest } from "./run-attempt-turn-request.js";
import type { CodexAttemptTurnState } from "./run-attempt-turn-state.js";
import { clearCodexBindingForClient } from "./session-binding.js";
import { withExclusiveCodexAppServerThread } from "./thread-ownership.js";

export async function cleanupCodexAttempt(
  resources: StartedCodexAttemptResources,
  turnRuntime: CodexAttemptTurnState,
  lifecycle: CodexAttemptLifecycleController,
  requestRuntime: Awaited<ReturnType<typeof prepareCodexAttemptTurnRequest>>,
  activeTurn: CodexAttemptActiveTurn,
) {
  const {
    prompt,
    state: resourceState,
    trajectoryRecorder,
    releaseCurrentRoute,
    releaseSharedClientLeaseAndRetireOneShotClient,
    releaseSandboxExecEnvironment,
    releaseNativeProcessAuthority,
    retainThreadSubscription,
    releaseThreadSubscription,
    runCleanupStep,
  } = resources;
  const { connection } = prompt.context.runtime;
  const { params, options, runAbortController, terminalState, bindingStore, bindingIdentity } =
    connection;
  const { state, steeringQueueRef, userInputBridgeRef, deadlines } = turnRuntime;
  const {
    maybeEmitFastModeAutoResetBestEffort,
    emitLifecycleTerminal,
    buildLifecycleTerminalMeta,
  } = lifecycle;
  const { codexModelCallDiagnostics } = requestRuntime;
  const { activeTurnId, abortListener, handle, freezeRunTerminalOutcome } = activeTurn;
  const incognito = isIncognitoSessionKey(params.sessionKey);
  resourceState.releaseInferenceContext?.();
  resourceState.releaseInferenceContext = undefined;
  prompt.context.attemptTools.scheduledAppAuthoritySourceRef.current = undefined;
  freezeRunTerminalOutcome();
  if (!state.projectionClosed) {
    activeTurn.activeProjector.prepareTerminalToolResultCheckpoint(
      prompt.context.attemptTools.toolBridge.telemetry,
    );
  }
  const projectionClose = state.projectionClosed
    ? undefined
    : activeTurn.activeProjector.closeProjection();
  state.projectionClosed = true;
  const checkpointCleanup = projectionClose
    ? runCleanupStep("codex-transcript-checkpoint", () => projectionClose)
    : undefined;
  if (params.oneShotCliRun) {
    await runCleanupStep("codex-abort-cleanup", () => state.abortCleanup);
  } else {
    await state.abortCleanup?.catch(() => {});
  }
  if (params.oneShotCliRun) {
    await runCleanupStep("codex-one-shot-terminals", () =>
      terminateCodexBackgroundTerminals(
        resourceState.client,
        resourceState.thread.threadId,
        true,
        undefined,
        undefined,
        params.config,
      ),
    );
  }
  let retainedOrdinaryThread: boolean | undefined;
  let refreshStopCompleted = false;
  try {
    await state.pluginRuntimeRefreshStop;
    refreshStopCompleted = true;
    steeringQueueRef.current?.cancel();
    if (params.isFinalFallbackAttempt !== false) {
      await maybeEmitFastModeAutoResetBestEffort();
    }
    codexModelCallDiagnostics.emitError(
      "codex app-server run completed without model-call terminal event",
    );
    emitLifecycleTerminal({
      phase: "error",
      error: "codex app-server run completed without lifecycle terminal event",
      ...buildLifecycleTerminalMeta({
        aborted: runAbortController.signal.aborted && !state.clientClosedAbort,
        timedOut: state.timeout !== undefined,
      }),
    });
    if (trajectoryRecorder && !resourceState.trajectoryEndRecorded) {
      trajectoryRecorder.recordEvent("session.ended", {
        status:
          state.timeout || (runAbortController.signal.aborted && !state.clientClosedAbort)
            ? "interrupted"
            : "cleanup",
        threadId: resourceState.thread.threadId,
        turnId: activeTurnId,
        timedOut: state.timeout !== undefined,
        aborted: runAbortController.signal.aborted && !state.clientClosedAbort,
      });
    }
    await runCleanupStep("codex-trajectory-flush", () => trajectoryRecorder?.flush());
    const pluginRuntimeRefreshing =
      state.pluginRuntimeRefreshStop !== undefined &&
      !runAbortController.signal.aborted &&
      terminalState.settledTurnStatus === "completed";
    const retainLiveIncognitoThread =
      !pluginRuntimeRefreshing && terminalState.settledTurnStatus === "completed" && incognito;
    retainedOrdinaryThread =
      !pluginRuntimeRefreshing &&
      ((retainLiveIncognitoThread &&
        resourceState.thread.liveThreadEphemeralPolicy !== undefined) ||
        ((terminalState.settledTurnStatus !== undefined || state.nativeCancellationConfirmed) &&
          !incognito &&
          params.cleanupBundleMcpOnRunEnd !== true &&
          resourceState.thread.liveThreadConfigFingerprint !== undefined &&
          !resourceState.thread.ringZeroConfigFingerprint)) &&
      (await retainThreadSubscription(state.nativeCancellationConfirmed && !incognito));
    const retainLiveThread =
      retainedOrdinaryThread ||
      (retainLiveIncognitoThread && resourceState.thread.liveThreadEphemeralPolicy === undefined);
    if (pluginRuntimeRefreshing) {
      await withExclusiveCodexAppServerThread({
        bindingStore,
        identity: bindingIdentity,
        threadId: resourceState.thread.threadId,
        run: () =>
          bindingStore.withLease(
            bindingIdentity,
            async () => {
              if (!(await releaseThreadSubscription(connection.assertCurrent))) {
                throw new Error("Plugin reload could not release the previous Codex thread.");
              }
              if (
                !(await clearCodexBindingForClient(
                  bindingStore,
                  bindingIdentity,
                  resourceState.thread,
                  connection.authority,
                ))
              ) {
                throw new Error("Codex plugin refresh lost its managed thread binding.");
              }
            },
            { assertCurrent: connection.assertCurrent, authority: connection.authority },
          ),
      });
    } else {
      const bindingReleased =
        incognito && !retainLiveThread
          ? await resources.clearThreadBinding(resourceState.thread)
          : true;
      if (
        !retainLiveThread &&
        bindingReleased &&
        !(await releaseThreadSubscription()) &&
        params.oneShotCliRun
      ) {
        await runCleanupStep("codex-one-shot-unsubscribe", async () => {
          throw new Error("Codex one-shot thread unsubscribe was not confirmed");
        });
      }
    }
  } finally {
    if (
      resourceState.thread.liveThreadOwnership ||
      (refreshStopCompleted && retainedOrdinaryThread === undefined)
    ) {
      await runCleanupStep("codex-unsettled-subscription", async () => {
        await releaseThreadSubscription();
      });
    }
    await runCleanupStep("codex-user-input-cancel", () =>
      userInputBridgeRef.current?.cancelPending(),
    );
    await runCleanupStep("codex-turn-deadline-clear", () => deadlines.dispose());
    await prompt.context.attemptTools.disposeTools(
      terminalState.settledTurnStatus === "completed"
        ? "completion"
        : state.timeout
          ? "timeout"
          : runAbortController.signal.aborted
            ? "cancel"
            : "error",
    );
    await runCleanupStep("codex-route-release", releaseCurrentRoute);
    await checkpointCleanup;
    await runCleanupStep(
      "codex-shared-client-release",
      releaseSharedClientLeaseAndRetireOneShotClient,
    );
    prompt.context.historyState.messages = [];
    const nativeHookRelay = resourceState.nativeHookRelay;
    resourceState.nativeHookRelay = undefined;
    await runCleanupStep("codex-native-hook-relay-release", async () => {
      if (!nativeHookRelay) {
        return;
      }
      if (state.shouldDelayNativeHookRelayUnregister && !params.oneShotCliRun) {
        scheduleCodexNativeHookRelayUnregister({
          relay: nativeHookRelay,
          hookTimeoutSec: options.nativeHookRelay?.hookTimeoutSec,
        });
      } else {
        nativeHookRelay.unregister();
      }
      await nativeHookRelay.drain();
    });
    await runCleanupStep("codex-sandbox-release", releaseSandboxExecEnvironment);
    await runCleanupStep("codex-native-process-source-release", releaseNativeProcessAuthority);
    await runCleanupStep("codex-abort-listener-remove", () => {
      runAbortController.signal.removeEventListener("abort", abortListener);
    });
    await runCleanupStep("codex-steering-cancel", () => steeringQueueRef.current?.cancel());
    await runCleanupStep("codex-active-run-clear", () => {
      clearActiveEmbeddedRun(
        params.sessionId,
        handle,
        params.sessionKey,
        params.sessionFile,
        undefined,
        activeTurn.activeRunAttachment,
      );
    });
  }
  await state.abortCleanup;
}
