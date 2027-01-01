import { resolveGroupToolPolicy } from "../../agents/agent-tools.policy.js";
import { trackProcessExit } from "../../agents/bash-process-registry.js";
import {
  cliBackendAcceptsAuthProfileForwarding,
  resolveCliExecutionAuthProfileId,
} from "../../agents/cli-execution-auth.js";
import { readCliExitUsage } from "../../agents/cli-runner/exit-usage.js";
import { resolveCliRuntimeToolsAllow } from "../../agents/cli-runner/tool-policy.js";
import { settleCliSessionResult } from "../../agents/cli-session-store.js";
import {
  applyCliSessionBindingResult,
  assertCliSessionBindingResultCommitAllowed,
} from "../../agents/cli-session.js";
import { withAdmittedCliCandidate } from "../../agents/embedded-agent-runner/run-entry-cli.js";
import { runEmbeddedAgentEntry } from "../../agents/embedded-agent-runner/run-entry.js";
import { createDeferredEmbeddedRunLifecycleManager } from "../../agents/embedded-agent-runner/run/deferred-lifecycle-owner.js";
import type { RunModelWorkState } from "../../agents/embedded-agent-runner/run/retry-budget.js";
import type { FastModeAutoProgressState } from "../../agents/fast-mode.js";
import { runAgentHarnessBeforeMessageWriteHook } from "../../agents/harness/hook-helpers.js";
import {
  keepsLearning,
  scheduledKnowledgeScribeBindings,
  scheduledScribe,
} from "../../agents/knowledge-scribe-scope.js";
import {
  getGeneratedMediaTaskIdsForSessionKey,
  hasNewGeneratedMediaTaskForSessionKey,
} from "../../agents/media-generation-activity.js";
import { runOutsidePreparedModelRuntimePluginGenerationScope } from "../../agents/prepared-model-runtime-generation-scope.js";
import { isPreparedModelRuntimePublicationSupersededError } from "../../agents/prepared-model-runtime.errors.js";
import { resolveProviderIdForAuth } from "../../agents/provider-auth-aliases.js";
import { resolveScheduledToolCallerContext } from "../../agents/scheduled-tool-policy.js";
import { resolveSessionSpeedModelRef } from "../../agents/session-model-ref.js";
import { resolveDeferredLifecycleTerminal } from "../../auto-reply/reply/agent-lifecycle-terminal.js";
import type { VerboseLevel } from "../../auto-reply/thinking.js";
import { hasCliSessionReuseMetadata } from "../../config/sessions/cli-session-binding.js";
import { registerCronRunExecSource } from "../../infra/cron-run-exec-source.js";
import { runOutsidePluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { resolveSessionPinnedHarnessId } from "../../sessions/agent-harness-session-key.js";
import {
  createUserTurnTranscriptRecorder,
  type UserTurnTranscriptRecorder,
} from "../../sessions/user-turn-transcript.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import { deliveryContextFromSession } from "../../utils/delivery-context.read.js";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import { resolveCronJobToolPolicyContext } from "../execution-context-admission.js";
import {
  resolveScheduledRunMemoryReceipt,
  resolveScheduledRunOwner,
} from "../execution-context-registry.js";
import { resolveCronSavedSubscription } from "../inference-binding.js";
import { prepareCronRunAdmission } from "../run-admission.js";
import { resolveCronAuthenticatedChannelRequester } from "../tools-allow-provenance.js";
import { isCommandStyleCronMessage } from "./command-style-prompt.js";
import { pickLastCronTextErrorPayload } from "./helpers.js";
import {
  assertCronCandidateSandboxPlacement,
  assertCronRuntimeAuthorityCandidate,
  resolveCliChildAbortSignal,
  resolveCronSandboxPlacement,
  type CronSandboxPlacement,
} from "./run-admission.js";
import { finalizeCronPromptForResolvedTools } from "./run-delivery-trace.js";
import {
  resolveBootstrapWarningSignaturesSeen,
  resolveCronAgentLane,
  resolveFastModeState,
  runCliAgent,
} from "./run-execution.runtime.js";
import type { CronRunExecutionParams } from "./run-execution.types.js";
import {
  prepareCronModelResolveInput,
  resolveCronFallbacksOverride,
} from "./run-fallback-policy.js";
import { setCronSessionAgentHarnessId, setCronSessionRuntimeModel } from "./run-session-state.js";
import { resolveSessionRuntimeOverrideForProvider } from "./run.runtime.js";
import type { CronCompletedPromptRun } from "./run.types.js";

type CronEmbeddedRuntime = typeof import("./run-embedded.runtime.js");

const cronEmbeddedRuntimeLoader = createLazyImportLoader<CronEmbeddedRuntime>(
  () => import("./run-embedded.runtime.js"),
);

export function createCronPromptExecutor(
  params: Omit<
    CronRunExecutionParams,
    | "commandBody"
    | "workspaceNotice"
    | "isAborted"
    | "agentVerboseDefault"
    | "runStartedAt"
    | "onPromptCompleted"
  > & {
    resolvedVerboseLevel: VerboseLevel;
    onPromptCompleted: (run: CronCompletedPromptRun) => void;
  },
) {
  const trigger = params.trigger === "event" ? "event" : "cron";
  const cronFallbacksOverride =
    params.modelFallbacksOverride ??
    resolveCronFallbacksOverride({ ...params, selectedModel: params.liveSelection });
  const fastModeStartedAtMs = Date.now();
  const fastModeAutoProgressState: FastModeAutoProgressState = {
    offAnnounced: false,
    resetAnnounced: false,
  };
  let bootstrapPromptWarningSignaturesSeen = resolveBootstrapWarningSignaturesSeen(
    params.cronSession.sessionEntry.systemPromptReport,
  );
  const bootstrapContextMode =
    (params.agentPayload?.lightContext ??
    isCommandStyleCronMessage(params.agentPayload?.message ?? ""))
      ? "lightweight"
      : undefined;
  const { sourceDelivery, runId, job, agentPayload } = params;
  const toolBindings = scheduledKnowledgeScribeBindings(job);
  const scheduledToolPolicy = resolveCronJobToolPolicyContext(job, agentPayload?.toolsAllow);
  const messageChannel = sourceDelivery.target.channel ?? params.resolvedDelivery.channel;
  if (scheduledToolPolicy?.mode === "account") {
    const callerContext = resolveScheduledToolCallerContext({ scheduledToolPolicy });
    resolveGroupToolPolicy({
      config: params.cfgWithAgentDefaults,
      sessionKey: scheduledToolPolicy.ownerSessionKey,
      messageProvider: callerContext.local ? messageChannel : (callerContext.channel ?? undefined),
      accountId: scheduledToolPolicy.ownerAccountId,
      requireConfiguredAccount: true,
      senderPolicyMode: "never",
    });
  }
  const finalizePromptForResolvedTools = ({
    prompt,
    messageToolAvailable,
  }: {
    prompt: string;
    messageToolAvailable: boolean;
  }) =>
    finalizeCronPromptForResolvedTools({
      prompt,
      execution: params.usesDetachedRunSession ? "detached" : "conversation",
      messageToolAvailable,
      deliveryRequested: params.deliveryRequested,
      resolvedDelivery: params.resolvedDelivery,
      sourceDelivery,
      messageToolFormatPrompt: params.messageToolFormatPrompt,
    });
  let pendingUserTurn:
    | {
        promptText: string;
        recorder: UserTurnTranscriptRecorder;
        canReadmitRuntime: boolean;
      }
    | undefined;
  let attemptMediaTaskIds: ReadonlySet<string> = new Set();
  let preparedSessionAvailable = params.preRunSessionPersisted;
  const currentAttemptCommittedMedia = () =>
    hasNewGeneratedMediaTaskForSessionKey(params.runSessionKey, attemptMediaTaskIds);

  let sandboxPlacement: CronSandboxPlacement | undefined;
  let modelWorkState: RunModelWorkState | undefined;
  const trackCronExecExit = (id: string) =>
    trackProcessExit(id, {
      agentId: params.agentId,
      sessionKey: params.runSessionKey,
    });
  const settleBackgroundRecovery = (work: RunModelWorkState) => {
    for (const receipt of work.cronExecRecoveryReceipts ?? []) {
      if (receipt.succeeded) {
        work.pendingCronExecDenial = undefined;
        work.cronExecRecoveryReceipts = undefined;
        return;
      }
    }
  };

  const resolveCarriedExecDenial = () => {
    if (trigger !== "cron" || !modelWorkState?.pendingCronExecDenial) {
      return undefined;
    }
    settleBackgroundRecovery(modelWorkState);
    return modelWorkState.pendingCronExecDenial;
  };
  const resolveLiveAuth = (provider: string) =>
    resolveProviderIdForAuth(provider, { config: params.cfgWithAgentDefaults }) ===
    resolveProviderIdForAuth(params.liveSelection.provider, {
      config: params.cfgWithAgentDefaults,
    })
      ? params.liveSelection
      : undefined;
  return async (
    promptText: string,
    runStartedAt: number,
    workspaceNotice?: string,
  ): Promise<CronCompletedPromptRun> => {
    let currentContextSnapshot: CronCompletedPromptRun["currentContextSnapshot"];
    let canReusePreparedSession = preparedSessionAvailable;
    preparedSessionAvailable = false;
    params.lifecycle.beginAttempt();
    const currentSessionTarget = () => ({
      agentId: params.agentId,
      sessionId: params.cronSession.sessionEntry.sessionId,
      sessionKey: params.runSessionKey,
      storePath: params.cronSession.storePath,
    });
    const userTurn =
      pendingUserTurn?.promptText === promptText
        ? pendingUserTurn
        : {
            promptText,
            canReadmitRuntime: true,
            recorder: createUserTurnTranscriptRecorder({
              input: { text: promptText, provenance: params.inputProvenance },
              target: () => ({
                ...currentSessionTarget(),
                sessionEntry: params.cronSession.sessionEntry,
                cwd: params.workspaceDir,
                config: params.cfgWithAgentDefaults,
              }),
              beforeMessageWrite: runAgentHarnessBeforeMessageWriteHook,
              errorContext: "cron user turn transcript",
            }),
          };
    pendingUserTurn = userTurn;
    const userTurnTranscriptRecorder = userTurn.recorder;
    const scheduledExecution = await params.occurrence.mint({
      cfg: params.cfgWithAgentDefaults,
      agentId: params.agentId,
      runId,
      runSessionKey: params.runSessionKey,
      executionSessionDelivery: deliveryContextFromSession(params.cronSession.sessionEntry),
      toolsAllow: params.agentPayload?.toolsAllow,
    });
    const ownerSender = params.occurrence.ownerSender?.();
    const runToolPolicy =
      scheduledToolPolicy && ownerSender
        ? { ...scheduledToolPolicy, ownerSender }
        : scheduledToolPolicy;
    const cronAdmission = prepareCronRunAdmission({
      storeAdmission: params.preRunSessionPersisted ? params.cronSession : undefined,
      scheduledExecution,
      // A read-only ceiling inherited from the scheduling conversation applies to this run.
      executionGrant:
        params.cronSession.sessionEntry.permissionMode === "read-only"
          ? { permissionMode: "read-only" }
          : undefined,
      admissionSource: params.admissionSource,
      ...(params.occurrence.childParent?.binding
        ? { assertSourceCurrent: params.occurrence.childParent.assertCurrent }
        : {}),
      deliveryAttemptFence: params.deliveryAttemptFence,
      cfg: params.cfgWithAgentDefaults,
      agentId: params.agentId,
      runId,
      sessionId: params.cronSession.sessionEntry.sessionId,
      sessionKey: params.runSessionKey,
      jobId: params.job.id,
      channelRequester: resolveCronAuthenticatedChannelRequester(params.job),
      toolsAllow: params.agentPayload?.toolsAllow,
      scheduledToolPolicy,
      executionIdentity: params.executionIdentity,
    });
    params.onPromptAdmission(cronAdmission);
    await params.recordScheduledMemoryParent?.(
      resolveScheduledRunMemoryReceipt(scheduledExecution.result),
    );
    using cronRunExecSource = new DisposableStack();
    try {
      cronRunExecSource.defer(
        registerCronRunExecSource(runId, {
          agentId: params.agentId,
          jobId: params.job.id,
          jobConfigRevision: resolveCronJobConfigRevision(params.job),
          jobName: params.job.name,
          standingGrantAuthority: cronAdmission.standingGrantAuthority,
        }),
      );
    } catch {}
    const { modelResolve, currentChannelId } = await prepareCronModelResolveInput({
      ...params,
      trigger,
      prompt: promptText,
      messageChannel,
    });
    const speedModel =
      resolveSessionSpeedModelRef(
        params.cfgWithAgentDefaults,
        params.cronSession.sessionEntry,
        params.agentId,
      ) ?? params.liveSelection;
    const entryParams: Parameters<typeof runEmbeddedAgentEntry>[0] = {
      preparedRunAdmission: cronAdmission.preparedRunAdmission,
      modelResolve,
      selection: {
        cfg: params.cfgWithAgentDefaults,
        provider: params.liveSelection.provider,
        model: params.liveSelection.model,
        sessionEntry: params.cronSession.sessionEntry,
        requestedRouteResolution: "resolved",
        pinnedHarnessId: resolveSessionPinnedHarnessId(params.cronSession.sessionEntry),
        cyberAccessProgram: params.job.cyberAccessProgram,
        agentDir: params.agentDir,
        userLockedAuthProfileId:
          params.liveSelection.authProfileIdSource === "user"
            ? params.liveSelection.authProfileId
            : undefined,
        fallbacksOverride: cronFallbacksOverride,
      },
      identity: {
        runId,
        sessionId: params.cronSession.sessionEntry.sessionId,
        lane: resolveCronAgentLane(params.lane),
        agentId: params.agentId,
        sessionKey: params.runSessionKey,
        sessionLifecycleRevision: params.cronSession.sessionEntry.lifecycleRevision ?? null,
      },
      harness: {
        workspaceDir: params.workspaceDir,
        sessionKey: params.runSessionKey,
        preparation: { kind: "direct" },
        resolveRuntimeOverride: (provider) =>
          resolveSessionRuntimeOverrideForProvider({
            provider,
            entry: params.cronSession.sessionEntry,
            cfg: params.cfgWithAgentDefaults,
          }),
        resolveAuthProfileId: (provider) => resolveLiveAuth(provider)?.authProfileId,
      },
      thinking: params.thinking,
      behavior: { kind: "command-rpc", hasCommittedSideEffect: currentAttemptCommittedMedia },
      sessionOverride: { kind: "preserve" },
      abortSignal: params.abortSignal,
      runCandidate: async (providerOverride, modelOverride, runOptions) => {
        const work = runOptions.modelWorkState;
        // A yielded command resumes in a fresh prompt. Carry only unresolved denial evidence.
        if (work && work !== modelWorkState && modelWorkState?.pendingCronExecDenial) {
          settleBackgroundRecovery(modelWorkState);
          work.pendingCronExecDenial = modelWorkState.pendingCronExecDenial;
          work.cronExecRecoveryReceipts = modelWorkState.cronExecRecoveryReceipts;
        }
        if (work && trigger === "cron") {
          work.trackCronExecExit = trackCronExecExit;
        }
        modelWorkState = work;
        currentContextSnapshot = undefined;
        const preparedSessionPersisted = canReusePreparedSession;
        canReusePreparedSession = false;
        const liveAuth = resolveLiveAuth(providerOverride);
        const savedSubscription = liveAuth
          ? resolveCronSavedSubscription(job, providerOverride, runOptions)
          : undefined;
        params.lifecycle.beginAttempt();
        attemptMediaTaskIds = getGeneratedMediaTaskIdsForSessionKey(params.runSessionKey);
        params.beforeCandidate?.();
        if (params.abortSignal?.aborted) {
          throw new Error(params.abortReason());
        }
        const sessionRuntimeOverride = runOptions.agentHarnessRuntimeOverride;
        const cliExecution = runOptions.route.kind === "cli";
        const executionProvider =
          runOptions.route.kind === "cli" ? runOptions.route.backend : providerOverride;
        const { plan } = runOptions;
        const candidateRuntime = plan.runtime;
        assertCronRuntimeAuthorityCandidate({
          authority: params.job.runtimeAuthority,
          candidateRuntime,
          cliExecution,
        });
        sandboxPlacement ??= resolveCronSandboxPlacement({
          cfg: params.cfgWithAgentDefaults,
          agentId: params.agentId,
          sessionKey: params.runSessionKey,
          preparedSessionEntry: params.cronSession.sessionEntry,
          inheritedSandbox: params.occurrence.childParent?.sandbox,
        });
        assertCronCandidateSandboxPlacement({
          ...sandboxPlacement,
          cliExecution,
          executionProvider,
        });
        const modelChanged = setCronSessionRuntimeModel({
          entry: params.cronSession.sessionEntry,
          provider: providerOverride,
          model: modelOverride,
        });
        const harnessChanged = setCronSessionAgentHarnessId({
          entry: params.cronSession.sessionEntry,
          agentHarnessId: candidateRuntime,
        });
        const reusePreparedSession =
          preparedSessionPersisted &&
          !runOptions.isFallbackRetry &&
          !cliExecution &&
          !modelChanged &&
          !harnessChanged;
        if (!reusePreparedSession) {
          await params.persistSessionEntry();
          await params.persistRunContinuationSession?.(undefined, {
            cliExecutionProvider: cliExecution ? executionProvider : undefined,
          });
        }
        const fastModeState = resolveFastModeState({
          cfg: params.cfgWithAgentDefaults,
          provider: providerOverride,
          model: modelOverride,
          agentId: params.agentId,
          sessionEntry: params.cronSession.sessionEntry,
          sessionModel: speedModel,
        });
        const buildCommonRunParams = () =>
          ({
            preparedRunAdmission: cronAdmission.preparedRunAdmission,
            workspaceDir: params.workspaceDir,
            cwd: params.cwd,
            sessionId: params.cronSession.sessionEntry.sessionId,
            sessionKey: params.runSessionKey,
            sessionTarget: currentSessionTarget(),
            agentId: params.agentId,
            trigger,
            jobId: params.job.id,
            toolBindings,
            ...cronAdmission.scheduledSender,
            messageActionTurnCapability: cronAdmission.messageActionTurnCapability,
            config: params.cfgWithAgentDefaults,
            prompt: promptText,
            runtimeContextFragments: workspaceNotice
              ? [{ kind: "runtime-instruction" as const, text: workspaceNotice }]
              : undefined,
            inputProvenance: params.inputProvenance,
            finalizePromptForResolvedTools,
            model: modelOverride,
            thinkLevel: plan.thinkLevel,
            thinkingExplicit: plan.thinkingExplicit,
            reasoningLevel: params.agentPayload?.includeReasoning ? "on" : undefined,
            timeoutMs: params.timeoutMs,
            runId,
            lane: resolveCronAgentLane(params.lane),
            terminalReplyExpectation: "optional",
            skillsSnapshot: params.skillsSnapshot,
            messageChannel,
            agentAccountId: params.resolvedDelivery.accountId,
            extraSystemPrompt: params.deliverySystemPrompt,
            extraSystemPromptTurnContext: params.deliverySystemPrompt
              ? { start: 0, text: params.deliverySystemPrompt }
              : undefined,
            sourceReplyDeliveryMode: sourceDelivery.sourceReplyDeliveryMode,
            requireExplicitMessageTarget: sourceDelivery.messageTool.requireExplicitTarget,
            messageToolFinalByDefault: sourceDelivery.messageTool.finalByDefault,
            scheduledToolPolicy: runToolPolicy,
            onExecutionStarted: (info?: { lifecycleGeneration?: string }) => {
              userTurn.canReadmitRuntime = false;
              return params.onExecutionStarted?.({
                ...info,
                ...(runOptions.isFallbackRetry ? { isFallback: true } : {}),
                provider: providerOverride,
                model: modelOverride,
              });
            },
            onExecutionPhase: (info) => {
              runOptions.observeMeteredPhase?.(info.phase);
              return params.onExecutionPhase?.({
                ...info,
                provider: providerOverride,
                model: modelOverride,
              });
            },
            bootstrapContextMode,
            bootstrapContextRunKind: "cron",
            bootstrapPromptWarningSignaturesSeen,
            bootstrapPromptWarningSignature: bootstrapPromptWarningSignaturesSeen.at(-1),
            fastMode: fastModeState.requestMode,
            fastModeAutoOnSeconds: fastModeState.fastAutoOnSeconds,
            fastModeStartedAtMs,
            fastModeAutoProgressState,
            isFinalFallbackAttempt: runOptions.isFinalFallbackAttempt,
            modelRoutingProvenance: runOptions.modelRoutingProvenance,
            modelWorkState: runOptions.modelWorkState,
            contextEngineLogicalTurnLease: runOptions.contextEngineLogicalTurnLease,
            onContextEngineTurnCandidate: runOptions.onContextEngineTurnCandidate,
            userTurnTranscriptRecorder,
            suppressNextUserMessagePersistence:
              userTurnTranscriptRecorder.hasPersisted() || userTurnTranscriptRecorder.isBlocked(),
          }) satisfies Partial<Parameters<CronEmbeddedRuntime["runCronEmbeddedAgent"]>[0]>;
        const cyberAccessProgram =
          runOptions.cyberAccessProgram ??
          params.job.cyberAccessProgram ??
          params.cronSession.sessionEntry.cyberAccessProgram;
        if (cliExecution) {
          const allowCliAuthProfileForwarding = cliBackendAcceptsAuthProfileForwarding({
            provider: executionProvider,
            config: params.cfgWithAgentDefaults,
            agentId: params.agentId,
          });
          const deferredLifecycle = createDeferredEmbeddedRunLifecycleManager({
            runId,
            agentId: params.agentId,
            sessionId: params.cronSession.sessionEntry.sessionId,
            sessionKey: params.runSessionKey,
            sessionFile: params.runSessionKey,
            abortSignal: resolveCliChildAbortSignal(
              params.abortSignal,
              params.occurrence.childParent?.signal,
            ),
          });
          try {
            const cliAbortSignal = deferredLifecycle.signal;
            const result = await withAdmittedCliCandidate(
              {
                claim: {
                  sessionId: params.cronSession.sessionEntry.sessionId,
                  sessionKey: params.runSessionKey,
                  agentId: params.agentId,
                  runId,
                },
                admission: {
                  preparedRunAdmission: cronAdmission.preparedRunAdmission,
                  abortSignal: cliAbortSignal,
                  trigger,
                  isFinalFallbackAttempt: runOptions.isFinalFallbackAttempt,
                },
                provider: executionProvider,
                readMode: "writable",
                getSessionEntry: () => params.cronSession.sessionEntry,
              },
              async ({ assertSettlementCurrent, cliSessionBinding: storedBinding }) => {
                const diagnosticOwner = deferredLifecycle.handoffToCli();
                const cliSessionBinding = params.cronSession.isNewSession
                  ? undefined
                  : storedBinding;
                const authProfileId = allowCliAuthProfileForwarding
                  ? await resolveCliExecutionAuthProfileId({
                      signal: cliAbortSignal,
                      assertRefreshAdmission: assertSettlementCurrent,
                      modelId: modelOverride,
                      cliExecutionProvider: executionProvider,
                      authProfileProvider: providerOverride,
                      config: params.cfgWithAgentDefaults,
                      agentDir: params.agentDir,
                      sessionBinding: cliSessionBinding,
                      savedSubscription,
                      selected: liveAuth?.authProfileId
                        ? {
                            authProfileId: liveAuth.authProfileId,
                            authProfileIdSource:
                              liveAuth.authProfileIdSource === "user" ? "user" : "auto",
                          }
                        : undefined,
                    })
                  : undefined;
                const guardedCliSessionBinding =
                  cliSessionBinding && hasCliSessionReuseMetadata(cliSessionBinding)
                    ? cliSessionBinding
                    : undefined;
                const candidateResult = await runCliAgent({
                  ...buildCommonRunParams(),
                  diagnosticOwner,
                  sessionEntry: params.cronSession.sessionEntry,
                  contextWindow: params.cronSession.sessionEntry.contextWindow,
                  cleanupCliLiveSessionOnRunEnd: params.usesDetachedRunSession,
                  sessionFile: params.runSessionKey,
                  storePath: params.cronSession.storePath,
                  persistAssistantTranscript: true,
                  modelProvider: providerOverride,
                  cyberAccessProgram,
                  requesterModel: { provider: providerOverride, model: modelOverride },
                  modelHasVision: plan.modelHasVision,
                  provider: executionProvider,
                  authProfileId,
                  cliSessionId: cliSessionBinding?.sessionId,
                  cliSessionBinding: guardedCliSessionBinding,
                  cliSessionBindingFacts: params.cliSessionBindingFacts,
                  toolsAllow: resolveCliRuntimeToolsAllow(params.agentPayload?.toolsAllow),
                  abortSignal: cliAbortSignal,
                });
                const classification = runOptions.classifyResult(candidateResult);
                const settledEntry = { ...params.cronSession.sessionEntry };
                if (
                  (candidateResult.meta.agentMeta?.clearCliSessionBinding === true ||
                    (!cliAbortSignal.aborted && !classification)) &&
                  applyCliSessionBindingResult(
                    settledEntry,
                    executionProvider,
                    candidateResult.meta.agentMeta,
                  )
                ) {
                  const assertCommitAllowed = () =>
                    assertCliSessionBindingResultCommitAllowed(
                      candidateResult.meta.agentMeta,
                      assertSettlementCurrent,
                      cliAbortSignal,
                    );
                  return await settleCliSessionResult(candidateResult, async () => {
                    await params.persistSessionEntry(assertCommitAllowed, settledEntry);
                    await params.persistRunContinuationSession?.(assertCommitAllowed);
                  });
                }
                return candidateResult;
              },
            );
            bootstrapPromptWarningSignaturesSeen = resolveBootstrapWarningSignaturesSeen(
              result.meta?.systemPromptReport,
            );
            return result;
          } catch (error) {
            params.onFailedCandidateUsage?.(readCliExitUsage(error));
            deferredLifecycle.signal.throwIfAborted();
            throw error;
          } finally {
            await deferredLifecycle.complete();
          }
        }
        const { runCronEmbeddedAgent } = await cronEmbeddedRuntimeLoader.load();
        const embeddedRunParams: Parameters<CronEmbeddedRuntime["runCronEmbeddedAgent"]>[0] = {
          ...buildCommonRunParams(),
          ...(keepsLearning(job)
            ? { retryTransientErrors: false, allowRejectedStepRetry: true }
            : {}),
          cleanupBundleMcpOnRunEnd: params.usesDetachedRunSession,
          allowGatewaySubagentBinding: true,
          messageTo: params.resolvedDelivery.to,
          messageThreadId: params.resolvedDelivery.threadId,
          currentChannelId,
          agentDir: params.agentDir,
          provider: providerOverride,
          agentHarnessRuntimeOverride: sessionRuntimeOverride,
          modelThinkingCapability: plan.modelThinkingCapability,
          requestedThinkLevel: plan.requestedThinkLevel,
          requestedRouteResolution: "resolved",
          modelFallbacksOverride: runOptions.modelFallbacksOverride,
          resolvedModelSelection: runOptions.resolvedModelSelection,
          cyberAccessProgram,
          authProfileId: runOptions.authProfileId ?? liveAuth?.authProfileId,
          authProfileIdSource: runOptions.authProfileId ? "user" : liveAuth?.authProfileIdSource,
          ...(runOptions.authProfileId || liveAuth?.authProfileIdSource === "user"
            ? { allowAuthProfileFallback: false }
            : {}),
          authProfileFailurePolicy: runOptions.authProfileFailurePolicy ?? "local_transient",
          verboseLevel: params.resolvedVerboseLevel,
          runTimeoutOverrideMs: params.runTimeoutOverrideMs,
          toolsAllow: params.agentPayload?.toolsAllow,
          savedSubscription,
          scheduledRuntimeAuthority: params.job.runtimeAuthority,
          scheduledRuntimeAuthorityRecoveryRequired:
            params.job.runtimeAuthorityRecoveryRequired === true,
          execSession: params.cronSession.sessionEntry,
          execOverrides: params.suppressExecNotifyOnExit
            ? {
                notifyOnExit: false,
                notifyOnExitEmptySuccess: false,
              }
            : undefined,
          deferTerminalLifecycle: true,
          onAgentEvent: params.lifecycle.note,
          disableMessageTool: !sourceDelivery.messageTool.enabled,
          forceMessageTool: sourceDelivery.messageTool.force,
          allowTransientCooldownProbe: runOptions.allowTransientCooldownProbe,
          releaseUnstartedProbe: runOptions.releaseUnstartedProbe,
          assistantErrorTranscript: runOptions.assistantErrorTranscript,
          abortSignal: params.abortSignal,
          onLaneWait: params.onLaneWait,
        };
        const result = await runCronEmbeddedAgent(embeddedRunParams, params, (snapshot) => {
          currentContextSnapshot = snapshot;
        });
        bootstrapPromptWarningSignaturesSeen = resolveBootstrapWarningSignaturesSeen(
          result.meta?.systemPromptReport,
        );
        return result;
      },
    };
    const plugin = toolBindings?.knowledge_plugin_corrections;
    const runEntry = () =>
      scheduledScribe.run(
        job.declarationKey?.startsWith("knowledge:scribe:") ? { plugin } : undefined,
        () => runEmbeddedAgentEntry(entryParams),
      );
    const fallbackResult = await runEntry()
      .catch((error: unknown) => {
        if (
          !isPreparedModelRuntimePublicationSupersededError(error) ||
          !userTurn.canReadmitRuntime ||
          params.abortSignal?.aborted ||
          currentAttemptCommittedMedia()
        ) {
          throw error;
        }
        userTurn.canReadmitRuntime = false;
        return runOutsidePreparedModelRuntimePluginGenerationScope(() =>
          runOutsidePluginRuntimeGenerationScope(runEntry),
        );
      })
      .catch((error: unknown) => {
        params.onPromptFailure?.(resolveCarriedExecDenial());
        params.lifecycle.capture("error", error);
        throw error;
      })
      .finally(() => cronRunExecSource.dispose());
    if (
      plugin &&
      (plugin.pending.size || !plugin.readSucceeded) &&
      !fallbackResult.result.meta.error &&
      fallbackResult.outcome !== "exhausted"
    ) {
      const { pending } = plugin;
      const message = pending.has("store")
        ? "The Knowledge store changed. Set up this Scribe again for the new store."
        : pending.has("reader")
          ? "This app’s access changed. In Automations, choose More actions → Delete for this schedule, then set up this Scribe again."
          : !pending.size
            ? "The Scribe couldn’t read the app. Check the connection and try again."
            : "The Scribe could not replace a saved fact. Review the original and try again.";
      fallbackResult.result.payloads = [{ text: message, isError: true }];
      fallbackResult.result.meta.error = { kind: "incomplete_turn", message, fallbackSafe: false };
    }
    const executionFailed = Boolean(
      fallbackResult.result.meta.error || fallbackResult.outcome === "exhausted",
    );
    const selectedError = executionFailed
      ? pickLastCronTextErrorPayload(fallbackResult.result.payloads ?? [])?.text?.trim()
      : undefined;
    const terminal = resolveDeferredLifecycleTerminal(
      fallbackResult.result,
      params.lifecycle,
      selectedError,
    );
    const executionError = terminal.error ?? (executionFailed ? "Agent run failed" : undefined);
    if (executionError) {
      params.lifecycle.capture("error", executionError, terminal.metadata);
    } else {
      params.lifecycle.capture("end", fallbackResult.result);
    }
    params.liveSelection.provider = fallbackResult.provider;
    params.liveSelection.model = fallbackResult.model;
    setCronSessionRuntimeModel({
      entry: params.cronSession.sessionEntry,
      provider: fallbackResult.provider,
      model: fallbackResult.model,
    });
    const completed = {
      runResult: fallbackResult.result,
      ...resolveScheduledRunOwner(scheduledExecution.result),
      carriedExecDenial: resolveCarriedExecDenial(),
      currentContextSnapshot,
      fallbackProvider: fallbackResult.provider,
      fallbackModel: fallbackResult.model,
      runStartedAt,
      runEndedAt: Date.now(),
    };
    params.onPromptCompleted(completed);
    await params.persistRunContinuationSession?.();
    pendingUserTurn = undefined;
    return completed;
  };
}
