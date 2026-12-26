import type { AgentHarnessRuntimeArtifactBinding } from "openclaw/plugin-sdk/agent-harness-runtime";
import { captureSessionEntryCurrentCheckAsync } from "openclaw/plugin-sdk/session-binding-runtime";
import { isIncognitoSessionKey } from "openclaw/plugin-sdk/session-key-runtime";
import { handleCodexAppServerApprovalRequest } from "./approval-bridge.js";
import {
  CODEX_APP_SERVER_UNSUBSCRIBE_TIMEOUT_MS,
  closeCodexStartupClientBestEffort,
  unsubscribeCodexThreadBestEffort,
} from "./attempt-client-cleanup.js";
import { retainCodexInstructionSources } from "./attempt-context.js";
import { resolveCodexStartupTimeoutMs } from "./attempt-timeouts.js";
import { resolveCodexAppServerVerifiedLocalHomeDir } from "./auth-start-options.js";
import {
  isCodexAppServerLiveThreadProtected,
  protectCodexAppServerLiveThread,
} from "./client-runtime.js";
import type { CodexAppServerClient } from "./client.js";
import { shouldAutoApproveCodexAppServerApprovals } from "./config.js";
import { CodexAppServerEventProjector } from "./event-projector.js";
import { buildCodexHookRequester } from "./hook-requester.js";
import { getCodexInferenceThreadQualification } from "./inference-routing.js";
import {
  buildCodexNativeHookRelayDisabledConfig,
  buildCodexNativeHookRelayConfig,
  CODEX_NATIVE_HOOK_RELAY_TTL_GRACE_MS,
  createCodexNativeHookRelay,
  type CodexNativeHookRelay,
} from "./native-hook-relay.js";
import { buildCodexNativeToolNames } from "./native-model-input-tools.js";
import { createCodexNativePreToolUseFailureBuffer } from "./native-pre-tool-use-failures.js";
import { CodexNativeProcessAuthority } from "./native-process-authority.js";
import {
  createNativeSubagentAssignmentStore,
  createNativeSubagentSessionAuthority,
  createNativeSubagentSubmissionStore,
} from "./native-subagent-assignment-store.js";
import { createCodexNativeSubagentHistoryOwner } from "./native-subagent-history-owner.js";
import { codexNativeSubagentMonitorRuntime } from "./native-subagent-monitor.js";
import type { CodexNativeSubagentSubmissionStore } from "./native-subagent-submission.js";
import type { CodexSandboxPolicy, CodexTurnEnvironmentParams } from "./protocol.js";
import {
  reportCodexBackgroundCleanupFailure,
  runCodexCleanupStep,
} from "./run-attempt-lifecycle.js";
import type { CodexAttemptPrompt } from "./run-attempt-prompt.js";
import {
  releaseCodexSandboxExecServerEnvironment,
  type CodexSandboxExecEnvironment,
} from "./sandbox-exec-server.js";
import { clearCodexBindingForClient } from "./session-binding.js";
import {
  clearSharedCodexAppServerClientIfCurrentAndUnclaimed,
  retainSharedCodexAppServerClientIfCurrent,
} from "./shared-client.js";
import type {
  CodexAppServerThreadLifecycleBinding,
  CodexStartOrResumeThreadParams,
  CodexThreadFinalConfigPatchDecision,
} from "./thread-lifecycle-types.js";
import {
  isSameCodexAppServerThreadOwner,
  retainCodexAppServerBindingSubscription,
} from "./thread-ownership.js";
import { isCodexNativeDelegationDisabledForRun } from "./thread-requests.js";
import { createCodexTrajectoryRecorder } from "./trajectory.js";
import {
  getCodexAppServerTurnRouter,
  type CodexAppServerTurnRouter,
  type CodexThreadRouteReservation,
} from "./turn-router.js";

const CODEX_ONE_SHOT_CLIENT_CLOSE_OPTIONS = {
  exitTimeoutMs: 6_000,
  forceKillDelayMs: 5_000,
} as const;

export function prepareCodexAttemptResources(prompt: CodexAttemptPrompt) {
  const { context } = prompt;
  const { runtime, attemptTools } = context;
  const { connection, hookChannelId } = runtime;
  const { bindingStore, bindingIdentity } = connection;
  const {
    appServer,
    params,
    effectiveCwd,
    sessionAgentId,
    contextSessionKey,
    runAbortController,
    sandbox,
    options,
    nativeHookRelayEvents,
  } = connection;
  const modelAdmissionSource = runtime.nativeToolSurfaceEnabled
    ? params.hostCapabilities.retainSourceAuthority?.()
    : undefined;
  let nativeModelAdmission: CodexStartOrResumeThreadParams["nativeModelAdmission"];
  try {
    nativeModelAdmission =
      runtime.nativeToolSurfaceEnabled && params.hostCapabilities.retainSourceAuthority
        ? modelAdmissionSource && modelAdmissionSource.modelPolicyRequired !== false
          ? "required"
          : options.nativeHookRelay?.enabled === false
            ? "disabled"
            : "optional"
        : undefined;
  } finally {
    modelAdmissionSource?.release();
  }
  let nativeProcessAuthorityReleased = false;
  const cleanupAuthority = connection.authority.withLiveness(() => {
    CodexNativeProcessAuthority.assertCleanup(nativeProcessAuthority, params.hostCapabilities);
    if (nativeProcessAuthorityReleased) {
      throw new Error("Codex attempt cleanup authority has ended");
    }
  });
  const clearThreadBinding = (thread: CodexAppServerThreadLifecycleBinding) =>
    clearCodexBindingForClient(bindingStore, bindingIdentity, thread, cleanupAuthority);
  const releaseNativeProcessAuthority = () => {
    if (!nativeProcessAuthorityReleased) {
      nativeProcessAuthorityReleased = true;
      nativeProcessAuthority?.release();
    }
  };
  const trajectoryRecorder = createCodexTrajectoryRecorder(params.hostCapabilities.trajectory);
  const initialResourceState: {
    client: CodexAppServerClient | undefined;
    thread: CodexAppServerThreadLifecycleBinding | undefined;
    turnRouter: CodexAppServerTurnRouter | undefined;
    sandboxExecEnvironment: CodexSandboxExecEnvironment | undefined;
    executionDisconnectError: Error | undefined;
    releaseInferenceContext: (() => void) | undefined;
  } = {
    client: undefined,
    thread: undefined,
    turnRouter: undefined,
    sandboxExecEnvironment: undefined,
    executionDisconnectError: undefined,
    releaseInferenceContext: undefined,
  };
  const state = {
    runtimeArtifact: undefined as AgentHarnessRuntimeArtifactBinding | undefined,
    turnRoute: undefined as CodexThreadRouteReservation | undefined,
    routeActivated: false,
    detachRouteAbort: (() => undefined) as () => void,
    trajectoryEndRecorded: false,
    nativeHookRelay: undefined as CodexNativeHookRelay | undefined,
    nativeSubagentMonitor: undefined as
      | Awaited<ReturnType<typeof codexNativeSubagentMonitorRuntime.register>>
      | undefined,
    runtimeContinuationStarted: false,
    releaseSharedClientLease: undefined as (() => void) | undefined,
    startupClientUnsafe: false,
    turnStartAttempted: false,
    nativeSettlementExpired: false,
    sharedCodexClientRetiredForOneShotCleanup: false,
    ...initialResourceState,
    codexEnvironmentSelection: undefined as CodexTurnEnvironmentParams[] | undefined,
    codexExecutionCwd: effectiveCwd,
    codexSandboxPolicy: undefined as CodexSandboxPolicy | undefined,
    restartContextEngineCodexThread: undefined as
      | (() => Promise<CodexAppServerThreadLifecycleBinding>)
      | undefined,
  };
  const projectorRef: { current?: CodexAppServerEventProjector } = {};
  const nativePreToolUseFailures = createCodexNativePreToolUseFailureBuffer({
    agentId: sessionAgentId,
    sessionId: params.sessionId,
    sessionKey: contextSessionKey,
    runId: params.runId,
    signal: runAbortController.signal,
  });
  const releaseSharedClientLeaseOnce = () => {
    const release = state.releaseSharedClientLease;
    state.releaseSharedClientLease = undefined;
    release?.();
  };
  const retireSharedCodexClientForOneShotCleanup = async () => {
    if (!params.oneShotCliRun || state.sharedCodexClientRetiredForOneShotCleanup) {
      return;
    }
    state.sharedCodexClientRetiredForOneShotCleanup = true;
    const client = state.client;
    const retired = clearSharedCodexAppServerClientIfCurrentAndUnclaimed(
      client,
      CODEX_ONE_SHOT_CLIENT_CLOSE_OPTIONS,
    );
    const result =
      client && retired.closed
        ? await client.closeAndWait(CODEX_ONE_SHOT_CLIENT_CLOSE_OPTIONS)
        : undefined;
    if (!result || result.cleanup === "uncertain") {
      throw new Error("Codex one-shot client cleanup could not be confirmed");
    }
  };
  const releaseSandboxExecEnvironment = async () => {
    const environment = state.sandboxExecEnvironment;
    state.sandboxExecEnvironment = undefined;
    if (environment) {
      await releaseCodexSandboxExecServerEnvironment(sandbox, environment);
    }
  };
  const releaseSharedClientLeaseAndRetireOneShotClient = async () => {
    if (connection.callerOwnedAttemptClient) {
      await releaseSandboxExecEnvironment();
      const ownedClient = state.releaseSharedClientLease ? state.client : undefined;
      const oneShotClose = params.oneShotCliRun
        ? ownedClient?.closeAndWait(CODEX_ONE_SHOT_CLIENT_CLOSE_OPTIONS)
        : undefined;
      releaseSharedClientLeaseOnce();
      if (ownedClient) {
        const result = await (oneShotClose ??
          ownedClient.closeAndWait(CODEX_ONE_SHOT_CLIENT_CLOSE_OPTIONS));
        if (params.oneShotCliRun && result.cleanup === "uncertain") {
          throw new Error("Codex isolated client cleanup could not be confirmed");
        }
      }
      return;
    }
    releaseSharedClientLeaseOnce();
    await retireSharedCodexClientForOneShotCleanup();
  };
  const runCleanupStep = (step: string, operation: () => Promise<void> | void | undefined) =>
    runCodexCleanupStep(params, step, async () => await operation());
  let nativeSubagentMonitorSettlement: Promise<void> | undefined;
  const unregisterNativeSubagentMonitor = async () => {
    const registration = state.nativeSubagentMonitor;
    state.nativeSubagentMonitor = undefined;
    if (registration) {
      nativeSubagentMonitorSettlement = registration.unregister();
    }
    await nativeSubagentMonitorSettlement;
  };
  const registerNativeSubagentMonitor = async ({
    client,
    thread,
  }: {
    client: CodexAppServerClient;
    thread: CodexAppServerThreadLifecycleBinding;
  }) => {
    const parentThreadId = thread.threadId;
    const requestCustody = params.hostCapabilities.captureRequestCustody?.();
    const { nativeHookRelay } = state;
    const sessionKey = params.sessionTarget?.sessionKey ?? params.sessionKey;
    const storePath = params.sessionTarget?.storePath;
    const parent =
      sessionKey && storePath
        ? await captureSessionEntryCurrentCheckAsync({
            agentId: params.sessionTarget?.agentId ?? sessionAgentId,
            sessionKey,
            storePath,
            errorMessage: "Native submission session lifecycle is no longer current.",
          })
        : undefined;
    let parentTransferred = false;
    let bindingGuard:
      | Awaited<ReturnType<typeof bindingStore.prepareNativeSubagentGuard>>
      | undefined;
    try {
      await unregisterNativeSubagentMonitor();
      connection.assertCurrent();
      const parentSession = parent?.entry;
      const historyOwner = createCodexNativeSubagentHistoryOwner({
        parentThreadId,
        sessionId: params.sessionId,
        ...(parentSession?.sessionId === params.sessionId
          ? { lifecycleRevision: parentSession.lifecycleRevision }
          : {}),
        binding: thread,
      });
      if (historyOwner && thread.lifecycle.preserveExistingBinding !== true) {
        bindingGuard = await bindingStore.prepareNativeSubagentGuard(bindingIdentity, historyOwner);
        if (!bindingGuard) {
          throw new Error("Codex native subagent binding guard is unavailable");
        }
      }
      const assertParentSessionCurrent = async () => parent?.assertCurrent();
      const parentWriteAuthority = createNativeSubagentSessionAuthority(parent);
      const submissionStore: CodexNativeSubagentSubmissionStore | undefined =
        historyOwner && thread.lifecycle.preserveExistingBinding !== true
          ? {
              ...createNativeSubagentSubmissionStore({
                bindingStore,
                assertBindingCurrent: bindingGuard!.assertCurrent,
                identity: bindingIdentity,
                owner: historyOwner,
                assertLifecycleCurrentAsync: assertParentSessionCurrent,
                authority: parentWriteAuthority,
              }),
              release: () => {
                bindingGuard?.release();
                parent?.release();
              },
            }
          : undefined;
      const assignmentStore =
        historyOwner && submissionStore
          ? createNativeSubagentAssignmentStore({
              bindingStore,
              assertBindingCurrent: bindingGuard!.assertCurrent,
              identity: bindingIdentity,
              owner: historyOwner,
              assertLifecycleCurrentAsync: () => assertParentSessionCurrent(),
              authority: parentWriteAuthority,
            })
          : undefined;
      const assertRegistrationCurrent = () => {
        runAbortController.signal.throwIfAborted();
        params.hostCapabilities.assertActive();
        connection.assertCurrent();
        if (submissionStore) {
          submissionStore.assertCurrent();
        }
        thread.liveThreadOwnership?.assertCurrent();
      };
      const retainModelSource = params.hostCapabilities.retainSourceAuthority;
      const modelSource = retainModelSource?.();
      try {
        const configurationQualification = getCodexInferenceThreadQualification(
          client,
          parentThreadId,
        );
        const registration = await codexNativeSubagentMonitorRuntime.register({
          client,
          parentThreadId,
          localCodexHome: resolveCodexAppServerVerifiedLocalHomeDir(
            appServer,
            connection.agentDir,
            client.getRuntimeIdentity()?.codexHome,
          ),
          ...(retainModelSource ? { modelSource } : {}),
          configurationQualification,
          unqualifiedModelExecution: modelSource && !configurationQualification ? true : undefined,
          onUnqualifiedModelCancelled: connection.abortExplicitly,
          requesterSessionKey: params.sessionKey,
          requesterStorePath: parent?.entryCurrent?.source.path ?? storePath,
          requesterTurnRunId: params.runId,
          requestCustody,
          nativeProcessAuthority,
          completionScope: params.agentHarnessCompletionScope,
          historyOwner,
          submissionStore,
          assignmentStore,
          agentId: sessionAgentId,
          assertCurrent: assertRegistrationCurrent,
          assertCurrentAsync: assertParentSessionCurrent,
          isTurnYielded: () => attemptTools.toolState.yieldDetected,
          captureNativeWaitDecisions: (...args) =>
            attemptTools.toolState.captureNativeWaitDecisions?.(...args),
          retainClient: retainSharedCodexAppServerClientIfCurrent.bind(undefined, client),
          retainParentThread: protectCodexAppServerLiveThread.bind(undefined, client),
          claimDirectChild: (threadId) => {
            if (!nativeHookRelay) {
              return undefined;
            }
            const route = getCodexAppServerTurnRouter(client).reserveThread({
              threadId,
              releaseOn: nativeHookRelay.childRouteSignal,
              onRequest: async (request, { turnId }, signal) => {
                if (!turnId || request.method !== "item/commandExecution/requestApproval") {
                  return undefined;
                }
                const isCurrent = await codexNativeSubagentMonitorRuntime.prepareChildApproval(
                  client,
                  threadId,
                  turnId,
                );
                if (!isCurrent) {
                  return undefined;
                }
                const decision = await nativeHookRelay.withChildApproval(
                  threadId,
                  signal,
                  (hostCapabilities) =>
                    handleCodexAppServerApprovalRequest({
                      method: request.method,
                      requestParams: request.params,
                      threadId,
                      turnId,
                      paramsForRun: { workspaceDir: params.workspaceDir, hostCapabilities },
                      // Codex child agents inherit the parent turn's cwd.
                      defaultCwd: state.codexExecutionCwd,
                      nativeHookRelay: { ...nativeHookRelay, parentThreadId },
                      signal,
                    }),
                );
                return isCurrent() ? decision : undefined;
              },
            });
            const release = nativeHookRelay.claimDirectChild(threadId);
            return () => {
              route.release();
              release();
            };
          },
          rejectPendingDirectChild: (childThreadId, reason) =>
            nativeHookRelay?.rejectPendingDirectChild(childThreadId, reason),
          ...(params.sessionKey && params.agentHarnessCompletionScope
            ? {
                onDirectChildAccepted: () => {
                  state.runtimeContinuationStarted = true;
                },
              }
            : {}),
        });
        parentTransferred = submissionStore !== undefined;
        try {
          await registration.ready;
          await assertParentSessionCurrent();
          assertRegistrationCurrent();
          if (!submissionStore) {
            const unregister = registration.unregister;
            registration.unregister = () =>
              unregister().finally(() => {
                bindingGuard?.release();
                parent?.release();
              });
          }
          state.nativeSubagentMonitor = registration;
          parentTransferred = true;
        } catch (error) {
          await registration.unregister();
          throw error;
        }
      } catch (error) {
        modelSource?.release();
        throw error;
      }
    } finally {
      if (!parentTransferred) {
        bindingGuard?.release();
        parent?.release();
      }
    }
  };
  const releaseCurrentRoute = async () => {
    state.releaseInferenceContext?.();
    state.releaseInferenceContext = undefined;
    state.detachRouteAbort();
    state.detachRouteAbort = () => undefined;
    state.turnRoute?.release();
    state.turnRoute = undefined;
    state.routeActivated = false;
    await unregisterNativeSubagentMonitor();
  };
  let subscriptionSettlement:
    | { thread: CodexAppServerThreadLifecycleBinding; retained: boolean }
    | undefined;
  const retainThreadSubscription = async (afterConfirmedStop = false): Promise<boolean> => {
    const { client, thread } = state;
    if (subscriptionSettlement && subscriptionSettlement.thread === thread) {
      return subscriptionSettlement.retained;
    }
    if (!client || !thread || thread.clientId !== client.getInstanceId()) {
      return false;
    }
    const hasNativeRetentionAuthority = () =>
      nativeProcessAuthority?.hasCurrentProcesses(client, thread.threadId) ||
      (afterConfirmedStop && isCodexAppServerLiveThreadProtected(client, thread.threadId));
    const unsettled = connection.terminalState.settledTurnStatus === undefined;
    if (afterConfirmedStop && unsettled && !hasNativeRetentionAuthority()) {
      return false;
    }
    if (state.nativeSettlementExpired) {
      return false;
    }
    const retained = await bindingStore.withLease(bindingIdentity, async () => {
      const prepared = await bindingStore.prepareRead(bindingIdentity);
      if (!prepared) {
        return false;
      }
      using bindingRead = { read: prepared.read, [Symbol.dispose]: prepared.release };
      if (state.nativeSettlementExpired) {
        return false;
      }
      let publicationStarted = false;
      let pending: Promise<boolean> | undefined;
      const publish = () => {
        publicationStarted = true;
        if (
          state.nativeSettlementExpired ||
          thread.clientId !== client.getInstanceId() ||
          !isSameCodexAppServerThreadOwner(bindingRead.read(), thread)
        ) {
          return;
        }
        if (hasNativeRetentionAuthority()) {
          cleanupAuthority.assertCurrent();
        } else {
          params.hostCapabilities.assertActive();
          connection.assertCurrent();
        }
        if (!state.turnStartAttempted) {
          runAbortController.signal.throwIfAborted();
        }
        thread.liveThreadOwnership?.assertCurrent();
        pending = retainCodexAppServerBindingSubscription(client, thread.threadId, {
          release: thread.liveThreadOwnership?.release,
          configFingerprint: thread.liveThreadConfigFingerprint,
          serviceTier: state.turnStartAttempted
            ? connection.mutable.pluginAppServer.serviceTier
            : thread.liveThreadOwnership?.serviceTier,
          ephemeralPolicy: thread.liveThreadEphemeralPolicy && {
            ...thread.liveThreadEphemeralPolicy,
            instructionSources: retainCodexInstructionSources(
              thread.preparedInstructionSources,
              context.workspaceBootstrapContext,
            ),
          },
        });
      };
      try {
        await (hasNativeRetentionAuthority()
          ? cleanupAuthority.withCurrent(publish)
          : connection.withCurrent(publish));
      } catch (error) {
        if (publicationStarted || !hasNativeRetentionAuthority()) {
          throw error;
        }
        await cleanupAuthority.withCurrent(publish);
      } finally {
        await pending;
      }
      return pending ?? false;
    });
    if (retained) {
      subscriptionSettlement = { thread, retained: true };
    }
    return retained;
  };
  const releaseThreadSubscription = async (assertCurrent?: () => void): Promise<boolean> => {
    const { client, thread } = state;
    if (!client || !thread || subscriptionSettlement?.thread === thread) {
      return true;
    }
    subscriptionSettlement = { thread, retained: false };
    if (thread.liveThreadOwnership) {
      try {
        await thread.liveThreadOwnership.release(thread.threadId);
        return true;
      } catch (error) {
        await closeCodexStartupClientBestEffort(client);
        throw error;
      }
    }
    if (state.nativeSettlementExpired) {
      await closeCodexStartupClientBestEffort(client);
      return false;
    }
    const released = await unsubscribeCodexThreadBestEffort(client, {
      threadId: thread.threadId,
      timeoutMs: CODEX_APP_SERVER_UNSUBSCRIBE_TIMEOUT_MS,
      assertCurrent,
      withCurrent: cleanupAuthority.withCurrent,
    });
    if (!released) {
      await closeCodexStartupClientBestEffort(client);
    }
    return released;
  };
  const cleanupBeforeActiveTurn = async () => {
    await runCleanupStep("codex-pre-turn-hook-fallback", () =>
      nativePreToolUseFailures.activateFallback(runAbortController.signal.aborted),
    );
    await runCleanupStep("codex-pre-turn-subscription", async () => {
      const { thread } = state;
      if (!thread || subscriptionSettlement?.thread === thread || state.startupClientUnsafe) {
        return;
      }
      let retained = false;
      try {
        retained = Boolean(
          !state.turnStartAttempted &&
          !runAbortController.signal.aborted &&
          params.cleanupBundleMcpOnRunEnd !== true &&
          thread.liveThreadOwnership &&
          (await retainThreadSubscription()),
        );
      } finally {
        if (!retained) {
          let bindingReleased = false;
          try {
            bindingReleased =
              !isIncognitoSessionKey(params.sessionKey) ||
              thread.lifecycle.preserveExistingBinding === true ||
              (await clearThreadBinding(thread));
          } finally {
            if (bindingReleased || thread.liveThreadOwnership) {
              await releaseThreadSubscription();
            }
          }
        }
      }
    });
    await runCleanupStep("codex-pre-turn-route-release", releaseCurrentRoute);
    const relay = state.nativeHookRelay;
    state.nativeHookRelay = undefined;
    await runCleanupStep("codex-pre-turn-native-hook-relay", async () => {
      relay?.unregister();
      await relay?.drain();
    });
    await runCleanupStep("codex-pre-turn-sandbox-release", releaseSandboxExecEnvironment);
    await runCleanupStep("codex-pre-turn-source-release", releaseNativeProcessAuthority);
    await runCleanupStep("codex-pre-turn-trajectory-flush", () => trajectoryRecorder?.flush());
    await runCleanupStep(
      "codex-pre-turn-shared-client-release",
      releaseSharedClientLeaseAndRetireOneShotClient,
    );
  };
  const startupTimeoutMs = resolveCodexStartupTimeoutMs({
    timeoutMs: params.timeoutMs,
    requestTimeoutMs: appServer.requestTimeoutMs,
    timeoutFloorMs: options.startupTimeoutFloorMs,
  });
  const requester = buildCodexHookRequester(params);
  const buildNativeHookRelayFinalConfigPatch = async (
    decision: CodexThreadFinalConfigPatchDecision,
    relayClient: CodexAppServerClient,
  ) => {
    const previousRelay = state.nativeHookRelay;
    previousRelay?.unregister();
    await previousRelay?.drain();
    connection.assertCurrent();
    const requiresProcessAdmission =
      nativeProcessAuthority?.requiresProcessAdmission && runtime.nativeToolSurfaceEnabled;
    const requiresModelAdmission =
      nativeModelAdmission !== undefined && decision.nativeModelInputTools !== undefined;
    const workspaceReadiness = runtime.nativeToolSurfaceEnabled
      ? params.hostCapabilities.workspaceReadiness
      : undefined;
    const requiresWorkspaceAdmission =
      workspaceReadiness !== undefined && decision.nativeModelInputTools !== undefined;
    if (workspaceReadiness && !requiresWorkspaceAdmission) {
      await workspaceReadiness.waitUntilReady();
      connection.assertCurrent();
    }
    const requiresExecutionAdmission =
      requiresProcessAdmission || requiresModelAdmission || requiresWorkspaceAdmission;
    const nativeToolNames = buildCodexNativeToolNames(decision.nativeModelInputTools);
    const relayEvents =
      requiresExecutionAdmission && !nativeHookRelayEvents.includes("pre_tool_use")
        ? [...nativeHookRelayEvents, "pre_tool_use" as const]
        : [...nativeHookRelayEvents];
    if (params.pluginHarnessToolPolicyRestricted === true) {
      state.nativeHookRelay = undefined;
      return {
        configPatch: buildCodexNativeHookRelayDisabledConfig(),
        nativeHookRelayGeneration: undefined,
      };
    }
    state.nativeHookRelay = createCodexNativeHookRelay({
      options: requiresExecutionAdmission
        ? { ...options.nativeHookRelay, enabled: true }
        : options.nativeHookRelay,
      generation:
        decision.action === "resume" ? decision.binding.nativeHookRelayGeneration : undefined,
      generationMismatchGraceMs:
        decision.action === "resume" && !decision.binding.nativeHookRelayGeneration
          ? CODEX_NATIVE_HOOK_RELAY_TTL_GRACE_MS
          : undefined,
      events: relayEvents,
      nativeToolNames,
      agentId: sessionAgentId,
      sessionId: params.sessionId,
      sessionKey: contextSessionKey,
      config: params.config,
      autoApproveMcpTools: shouldAutoApproveCodexAppServerApprovals(appServer),
      projectedMcpServers: runtime.bundleMcpThreadConfig.configPatch?.mcp_servers,
      runId: params.runId,
      channelId: hookChannelId,
      ...(requester ? { requester } : {}),
      approvalContext: {
        trigger: params.trigger,
        approvalReviewerDeviceId: params.approvalReviewerDeviceId,
        turnSourceChannel: params.messageChannel ?? params.messageProvider,
        turnSourceTo: params.currentMessagingTarget ?? params.currentChannelId,
        turnSourceAccountId: params.agentAccountId,
        turnSourceThreadId: params.currentThreadTs,
      },
      attemptTimeoutMs: params.timeoutMs,
      startupTimeoutMs,
      turnStartTimeoutMs: params.timeoutMs,
      signal: runAbortController.signal,
      hostCapabilities: params.hostCapabilities,
      nativeProcessAuthority: requiresProcessAdmission
        ? { owner: nativeProcessAuthority, client: () => relayClient }
        : undefined,
      nativeModelAdmission: requiresModelAdmission
        ? {
            client: () => relayClient,
            threadId: () => state.thread?.threadId,
            tools: decision.nativeModelInputTools,
            readQualification: (threadId) =>
              getCodexInferenceThreadQualification(relayClient, threadId),
          }
        : undefined,
      remoteCallback: appServer.nativeHookRelay && {
        config: appServer.nativeHookRelay,
        client: relayClient,
        timeoutMs: appServer.requestTimeoutMs,
        onCleanupFailure: (error) => reportCodexBackgroundCleanupFailure(params, error),
      },
      assertCurrent: connection.assertLegacyCurrent,
      assertCurrentAsync: runtime.nativeExecutionPolicy.assertCurrent,
      retainExecutionPolicy: runtime.nativeExecutionPolicy.retain,
      onPreToolUseFailure: (failure) => {
        const projector = projectorRef.current;
        if (projector) {
          projector.recordNativeToolPreToolUseFailure(failure);
        } else {
          nativePreToolUseFailures.record(failure);
        }
      },
      onNativeSubagentSubmission: runtime.nativeToolSurfaceEnabled
        ? async (receipt, assertCurrent) => {
            const monitor = state.nativeSubagentMonitor;
            if (!monitor) {
              throw new Error("Native submission monitor is unavailable");
            }
            await monitor.observeSubmissionAcknowledgement(receipt, assertCurrent);
          }
        : undefined,
    });
    await state.nativeHookRelay?.prepareInvocation();
    connection.assertCurrent();
    if (
      !isCodexNativeDelegationDisabledForRun(
        params,
        undefined,
        runtime.nativeExecutionPolicy.policy,
      )
    ) {
      params.hostCapabilities.assertNativeSubagentSpawnAllowed?.();
    }
    return {
      configPatch: state.nativeHookRelay
        ? buildCodexNativeHookRelayConfig({
            relay: state.nativeHookRelay,
            nativeToolNames,
            events: relayEvents,
            hookTimeoutSec: requiresWorkspaceAdmission
              ? Math.max(options.nativeHookRelay?.hookTimeoutSec ?? 0, params.timeoutMs / 1_000)
              : options.nativeHookRelay?.hookTimeoutSec,
          })
        : options.nativeHookRelay?.enabled === false
          ? buildCodexNativeHookRelayDisabledConfig()
          : undefined,
      nativeHookRelayGeneration: state.nativeHookRelay?.generation,
    };
  };
  const nativeProcessAuthority = params.hostCapabilities.retainSourceAuthority
    ? new CodexNativeProcessAuthority(
        params.hostCapabilities,
        (error) => reportCodexBackgroundCleanupFailure(params, error),
        Boolean(sandbox?.enabled && sandbox.backend),
      )
    : undefined;
  return {
    prompt,
    trajectoryRecorder,
    state,
    projectorRef,
    pendingNativePreToolUseFailures: nativePreToolUseFailures.pending,
    nativeModelAdmission,
    nativeProcessAuthority,
    releaseNativeProcessAuthority,
    releaseSharedClientLeaseAndRetireOneShotClient,
    releaseSandboxExecEnvironment,
    runCleanupStep,
    registerNativeSubagentMonitor,
    releaseCurrentRoute,
    clearThreadBinding,
    retainThreadSubscription,
    releaseThreadSubscription,
    cleanupBeforeActiveTurn,
    startupTimeoutMs,
    buildNativeHookRelayFinalConfigPatch,
  };
}

export type CodexAttemptResources = ReturnType<typeof prepareCodexAttemptResources>;
