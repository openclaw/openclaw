/** Executes one isolated cron prompt with model fallback candidates. */
import { resolveGroupToolPolicy } from "../../agents/agent-tools.policy.js";
import { resolveCliBackendConfig } from "../../agents/cli-backends.js";
import {
  cliBackendAcceptsAuthProfileForwarding,
  resolveCliExecutionAuthProfileId,
} from "../../agents/cli-execution-auth.js";
import { resolveCliRuntimeToolsAllow } from "../../agents/cli-runner/tool-policy.js";
import { settleCliSessionResult } from "../../agents/cli-session-store.js";
import {
  applyCliSessionBindingResult,
  assertCliSessionBindingResultCommitAllowed,
} from "../../agents/cli-session.js";
import { runEmbeddedAgentEntry } from "../../agents/embedded-agent-runner/run-entry.js";
import { createDeferredEmbeddedRunLifecycleManager } from "../../agents/embedded-agent-runner/run/deferred-lifecycle-owner.js";
import type { FastModeAutoProgressState } from "../../agents/fast-mode.js";
import { runAgentHarnessBeforeMessageWriteHook } from "../../agents/harness/hook-helpers.js";
import { scheduledKnowledgeScribeBindings } from "../../agents/knowledge-scribe-scope.js";
import {
  getGeneratedMediaTaskIdsForSessionKey,
  hasNewGeneratedMediaTaskForSessionKey,
} from "../../agents/media-generation-activity.js";
import {
  findModelInCatalog,
  modelSupportsInput,
  prepareModelRunCapabilities,
} from "../../agents/model-catalog-lookup.js";
import { resolveConfiguredThinkingDefault } from "../../agents/model-thinking-default.js";
import { resolveScheduledToolCallerContext } from "../../agents/scheduled-tool-policy.js";
import { createUnrecordedScheduledAccountRefusal } from "../../agents/scheduled-unrecorded-account.js";
import { withLocalSessionPlacementTurnSettlement } from "../../agents/session-placement-admission.js";
import { resolveDeferredLifecycleTerminal } from "../../auto-reply/reply/agent-lifecycle-terminal.js";
import type { VerboseLevel } from "../../auto-reply/thinking.js";
import { hasCliSessionReuseMetadata } from "../../config/sessions/cli-session-binding.js";
import { buildGenericCliContextEngineHostSupport } from "../../context-engine/host-compat.js";
import { registerCronRunExecSource } from "../../infra/cron-run-exec-source.js";
import {
  createUserTurnTranscriptRecorder,
  type UserTurnTranscriptRecorder,
} from "../../sessions/user-turn-transcript.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import { deliveryContextFromSession } from "../../utils/delivery-context.read.js";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import { resolveCronJobToolPolicyContext } from "../execution-context-admission.js";
import { resolveScheduledRunMemoryReceipt } from "../execution-context-registry.js";
import { prepareCronRunAdmission } from "../run-admission.js";
import { prepareCronRunInference } from "../run-inference.js";
import { resolveCronAuthenticatedChannelRequester } from "../tools-allow-provenance.js";
import { isCommandStyleCronMessage } from "./command-style-prompt.js";
import {
  assertCronCandidateSandboxPlacement,
  assertCronCliAccessProgram,
  assertCronRuntimeAuthorityCandidate,
  resolveCliChildAbortSignal,
  resolveCronSandboxPlacement,
  type CronSandboxPlacement,
} from "./run-admission.js";
import {
  createCronCandidateExecutionResolver,
  createCronRuntimeOverrideResolver,
} from "./run-candidate-runtime.js";
import { finalizeCronPromptForResolvedTools } from "./run-delivery-trace.js";
import {
  getCliSessionBinding,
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
import { resolveThinkingSelection } from "./run.runtime.js";
import type { CronCompletedPromptRun } from "./run.types.js";

type CronEmbeddedRuntime = typeof import("./run-embedded.runtime.js");

const cronEmbeddedRuntimeLoader = createLazyImportLoader<CronEmbeddedRuntime>(
  () => import("./run-embedded.runtime.js"),
);

/** Creates the model-fallback executor for one isolated cron prompt run. */
export function createCronPromptExecutor(
  params: Omit<
    CronRunExecutionParams,
    "commandBody" | "isAborted" | "agentVerboseDefault" | "runStartedAt" | "onPromptCompleted"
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
      }
    | undefined;
  let attemptMediaTaskIds: ReadonlySet<string> = new Set();
  let thinkingCatalog = params.thinkingCatalog;
  let hydratedThinkingSelection: string | undefined;
  let preparedSessionAvailable = params.preRunSessionPersisted;
  const currentAttemptCommittedMedia = () =>
    hasNewGeneratedMediaTaskForSessionKey(params.runSessionKey, attemptMediaTaskIds);

  const resolveCandidateExecution = createCronCandidateExecutionResolver(params);
  // Resolved once per isolated run from the prepared session entry; every
  // candidate (initial, fallback, override) reuses the same placement facts.
  let sandboxPlacement: CronSandboxPlacement | undefined;

  return async (promptText: string, runStartedAt: number): Promise<CronCompletedPromptRun> => {
    let currentContextSnapshot: CronCompletedPromptRun["currentContextSnapshot"];
    using inferenceLease = new DisposableStack();
    const binding = job.inferenceBinding;
    const inference = await prepareCronRunInference({
      job,
      binding,
      cfg: params.cfgWithAgentDefaults,
      agentDir: params.agentDir,
    });
    if (inference) {
      inferenceLease.defer(inference.dispose);
    }
    let canReusePreparedSession = preparedSessionAvailable;
    preparedSessionAvailable = false;
    // A retry can fail during preparation, before any backend start callback.
    params.lifecycle.beginAttempt();
    const sessionTarget = {
      agentId: params.agentId,
      sessionId: params.cronSession.sessionEntry.sessionId,
      sessionKey: params.runSessionKey,
      storePath: params.cronSession.storePath,
    };
    const userTurnTranscriptRecorder =
      pendingUserTurn?.promptText === promptText
        ? pendingUserTurn.recorder
        : createUserTurnTranscriptRecorder({
            input: { text: promptText, provenance: params.inputProvenance },
            target: {
              ...sessionTarget,
              sessionEntry: params.cronSession.sessionEntry,
              cwd: params.workspaceDir,
              config: params.cfgWithAgentDefaults,
            },
            beforeMessageWrite: runAgentHarnessBeforeMessageWriteHook,
            errorContext: "cron user turn transcript",
          });
    pendingUserTurn = { promptText, recorder: userTurnTranscriptRecorder };
    const scheduledExecution = await params.occurrence.mint({
      cfg: params.cfgWithAgentDefaults,
      agentId: params.agentId,
      runId,
      runSessionKey: params.runSessionKey,
      executionSessionDelivery: deliveryContextFromSession(params.cronSession.sessionEntry),
      toolsAllow: params.agentPayload?.toolsAllow,
      operatorAuthority: params.operatorAuthority,
    });
    const cronAdmission = prepareCronRunAdmission({
      storeAdmission: params.preRunSessionPersisted ? params.cronSession : undefined,
      scheduledExecution,
      operatorAuthority: params.operatorAuthority,
      admissionSource: params.admissionSource,
      // A child running in its parent's workspace loses every effect once that parent resets.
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
    // Sessions this attempt spawns resolve memory through the row's receipt, so
    // it must name this occurrence's admitted parent before the agent runs.
    await params.recordScheduledMemoryParent?.(
      resolveScheduledRunMemoryReceipt(scheduledExecution.result),
    );
    // Record the cron source fact at its producer for the run's lifetime so
    // exec-approval creation and standing-grant use never infer job identity
    // from session keys or run ids. Cleared when the run settles. A job whose
    // config cannot be canonicalized simply keeps standing grants inert; the
    // run itself must never fail for this diagnostic-side registration.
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
    } catch {
      // Non-canonicalizable job config: no grant registration for this run.
    }
    const { modelResolve, currentChannelId } = await prepareCronModelResolveInput({
      ...params,
      trigger,
      prompt: promptText,
      messageChannel,
    });
    const fallbackResult = await runEmbeddedAgentEntry({
      preparedRunAdmission: cronAdmission.preparedRunAdmission,
      modelResolve,
      selection: {
        cfg: params.cfgWithAgentDefaults,
        provider: params.liveSelection.provider,
        model: params.liveSelection.model,
        requestedRouteResolution: "resolved",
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
        resolveRuntimeOverride: createCronRuntimeOverrideResolver(params),
        resolveContextEngineHost: (provider, model, runtimeOverride) => {
          const { executionProvider, cliExecution } = resolveCandidateExecution(
            provider,
            model,
            runtimeOverride,
          );
          if (!cliExecution) {
            return undefined;
          }
          const backend = resolveCliBackendConfig(executionProvider, params.cfgWithAgentDefaults, {
            agentId: params.agentId,
          });
          return buildGenericCliContextEngineHostSupport({
            backendId: backend?.id ?? executionProvider,
            ...(backend?.contextEngineHostCapabilities
              ? { capabilities: backend.contextEngineHostCapabilities }
              : {}),
          });
        },
      },
      behavior: { kind: "command-rpc", hasCommittedSideEffect: currentAttemptCommittedMedia },
      sessionOverride: { kind: "preserve" },
      abortSignal: params.abortSignal,
      runCandidate: async (providerOverride, modelOverride, runOptions) => {
        currentContextSnapshot = undefined;
        const preparedSessionPersisted = canReusePreparedSession;
        canReusePreparedSession = false;
        params.lifecycle.beginAttempt();
        attemptMediaTaskIds = getGeneratedMediaTaskIdsForSessionKey(params.runSessionKey);
        if (params.abortSignal?.aborted) {
          throw new Error(params.abortReason());
        }
        const {
          sessionRuntimeOverride,
          executionProvider,
          cliExecution,
          runtime: candidateRuntime,
        } = resolveCandidateExecution(
          providerOverride,
          modelOverride,
          runOptions.agentHarnessRuntimeOverride,
        );
        const candidateConfiguredThinkLevel =
          params.immutableThinkLevel ??
          resolveConfiguredThinkingDefault({
            cfg: params.cfgWithAgentDefaults,
            agentId: params.agentId,
            provider: providerOverride,
            model: modelOverride,
          });
        // A fallback or runtime switch needs its own capability proof; retries reuse that selection.
        const thinkingSelectionKey = `${providerOverride}/${modelOverride}\0${candidateRuntime}`;
        if (
          (candidateConfiguredThinkLevel !== "off" || candidateRuntime !== "openclaw") &&
          hydratedThinkingSelection !== thinkingSelectionKey
        ) {
          hydratedThinkingSelection = thinkingSelectionKey;
          const runtimeCatalog = await params.loadThinkingCatalog(
            providerOverride,
            modelOverride,
            candidateRuntime,
          );
          thinkingCatalog = runtimeCatalog.length > 0 ? runtimeCatalog : thinkingCatalog;
        }
        // Revalidate the candidate without rewriting the durable thinking preference.
        const { level: candidateThinkLevel } = resolveThinkingSelection({
          cfg: params.cfgWithAgentDefaults,
          agentId: params.agentId,
          provider: providerOverride,
          model: modelOverride,
          level: candidateConfiguredThinkLevel,
          catalog: thinkingCatalog,
          agentRuntime: candidateRuntime,
        });
        inference?.assertCandidate(providerOverride, cliExecution, candidateRuntime);
        assertCronRuntimeAuthorityCandidate({
          authority: params.job.runtimeAuthority,
          candidateRuntime,
          cliExecution,
        });
        // CLI backends execute on the gateway host; a session whose configured
        // sandbox claims containment must fail closed instead of dispatching
        // there. Covers every candidate: initial selection, fallbacks, and
        // harness/runtime overrides. Unowned preflight errors are terminal for
        // the whole fallback chain, so this cannot silently switch models.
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
        // The validated candidate that admits detached work owns its continuation
        // even if the provider throws before returning result metadata.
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
        // Preparation already saved this embedded candidate and initialized its continuation.
        // Native bindings and later attempts still publish their owner before execution.
        if (!reusePreparedSession) {
          await params.persistSessionEntry();
          await params.persistRunContinuationSession?.(undefined, {
            cliExecutionProvider: cliExecution ? executionProvider : undefined,
          });
        }
        // CLI providers can resume provider-native sessions; embedded providers
        // use OpenClaw's transcript/session file plus prompt-cache affinity.
        const fastModeState = resolveFastModeState({
          cfg: params.cfgWithAgentDefaults,
          provider: providerOverride,
          model: modelOverride,
          agentId: params.agentId,
          sessionEntry: params.cronSession.sessionEntry,
        });
        // Snapshot mutable session and transcript facts only when the runtime is invoked.
        const buildCommonRunParams = () =>
          ({
            preparedRunAdmission: cronAdmission.preparedRunAdmission,
            workspaceDir: params.workspaceDir,
            cwd: params.cwd,
            sessionId: params.cronSession.sessionEntry.sessionId,
            sessionKey: params.runSessionKey,
            sessionTarget,
            agentId: params.agentId,
            trigger,
            jobId: params.job.id,
            toolBindings: scheduledKnowledgeScribeBindings(job),
            // Embedded, Codex and CLI candidates share this one sender bit for the run;
            // the CLI loopback reads the same decision from the run's context.
            ...cronAdmission.scheduledSender,
            messageActionTurnCapability: cronAdmission.messageActionTurnCapability,
            config: params.cfgWithAgentDefaults,
            prompt: promptText,
            inputProvenance: params.inputProvenance,
            finalizePromptForResolvedTools,
            model: modelOverride,
            thinkLevel: candidateThinkLevel,
            thinkingExplicit: candidateConfiguredThinkLevel !== undefined,
            reasoningLevel: params.agentPayload?.includeReasoning ? "on" : undefined,
            timeoutMs: params.timeoutMs,
            runId,
            lane: resolveCronAgentLane(params.lane),
            // Scheduling permits silence; an announce route only selects where output goes.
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
            scheduledToolPolicy,
            onExecutionStarted: (info?: { lifecycleGeneration?: string }) =>
              params.onExecutionStarted?.({
                ...info,
                ...(runOptions.isFallbackRetry ? { isFallback: true } : {}),
                provider: providerOverride,
                model: modelOverride,
              }),
            onExecutionPhase: (info) =>
              params.onExecutionPhase?.({
                ...info,
                provider: providerOverride,
                model: modelOverride,
              }),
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
          assertCronCliAccessProgram(cyberAccessProgram, providerOverride);
          const allowCliAuthProfileForwarding = cliBackendAcceptsAuthProfileForwarding({
            provider: executionProvider,
            config: params.cfgWithAgentDefaults,
            agentId: params.agentId,
          });
          // Keep CLI work visible to recovery until execution and settlement finish.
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
            const result = await withLocalSessionPlacementTurnSettlement(
              {
                sessionId: params.cronSession.sessionEntry.sessionId,
                sessionKey: params.runSessionKey,
                agentId: params.agentId,
                runId,
              },
              async (assertSettlementCurrent) => {
                const diagnosticOwner = deferredLifecycle.handoffToCli();
                const cliSessionBinding = params.cronSession.isNewSession
                  ? undefined
                  : await getCliSessionBinding(params.cronSession.sessionEntry, executionProvider);
                const resolveForwardedProfile = (
                  selected: Parameters<typeof resolveCliExecutionAuthProfileId>[0]["selected"],
                ) =>
                  allowCliAuthProfileForwarding
                    ? resolveCliExecutionAuthProfileId({
                        cliExecutionProvider: executionProvider,
                        authProfileProvider: providerOverride,
                        config: params.cfgWithAgentDefaults,
                        agentDir: params.agentDir,
                        sessionBinding: cliSessionBinding,
                        selected,
                      })
                    : Promise.resolve(undefined);
                const resolveLiveProfile = () =>
                  resolveForwardedProfile(
                    params.liveSelection.authProfileId
                      ? {
                          authProfileId: params.liveSelection.authProfileId,
                          authProfileIdSource:
                            params.liveSelection.authProfileIdSource === "user" ? "user" : "auto",
                        }
                      : undefined,
                  );
                // The recorded provider runs only when this backend forwards exactly its account;
                // other providers select their account live.
                const authProfileId = inference
                  ? await inference.resolveCliAuthProfile(
                      providerOverride,
                      resolveForwardedProfile,
                      () =>
                        // A bound job's selection names its recorded account; others select live.
                        resolveForwardedProfile(undefined),
                    )
                  : await resolveLiveProfile();
                if (trigger === "cron" && !binding && authProfileId) {
                  throw createUnrecordedScheduledAccountRefusal({
                    jobId: params.job.id,
                    runtime: executionProvider,
                    modelRef: `${providerOverride}/${modelOverride}`,
                    profileId: authProfileId,
                  });
                }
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
                  requesterModel: { provider: providerOverride, model: modelOverride },
                  modelHasVision: modelSupportsInput(
                    findModelInCatalog(thinkingCatalog ?? [], providerOverride, modelOverride),
                    "image",
                  ),
                  provider: executionProvider,
                  authProfileId,
                  // Keep the recorded credential lifetime live through CLI preparation and launch.
                  assertCurrent: inference
                    ? () => {
                        assertSettlementCurrent();
                        inference.assertCurrent(providerOverride);
                      }
                    : undefined,
                  nativeAuthOnly: trigger === "cron" && !binding ? true : undefined,
                  cliSessionId: cliSessionBinding?.sessionId,
                  cliSessionBinding: guardedCliSessionBinding,
                  cliSessionBindingFacts: params.cliSessionBindingFacts,
                  toolsAllow: resolveCliRuntimeToolsAllow(params.agentPayload?.toolsAllow),
                  abortSignal: cliAbortSignal,
                });
                const classification = runOptions.classifyResult(candidateResult);
                // Cleanup can seal this run after rejection. Publish the candidate
                // to the live entry only once the base persistence owner accepts it.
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
              {
                preparedRunAdmission: cronAdmission.preparedRunAdmission,
                abortSignal: cliAbortSignal,
                trigger,
                isFinalFallbackAttempt: runOptions.isFinalFallbackAttempt,
              },
            );
            bootstrapPromptWarningSignaturesSeen = resolveBootstrapWarningSignaturesSeen(
              result.meta?.systemPromptReport,
            );
            return result;
          } catch (error) {
            // Process cancellation must retain the owner's terminal reason across fallback.
            deferredLifecycle.signal.throwIfAborted();
            throw error;
          } finally {
            await deferredLifecycle.complete();
          }
        }
        const { runCronEmbeddedAgent } = await cronEmbeddedRuntimeLoader.load();
        // Embedded runs receive both the explicit route and the current-channel
        // id so message-tool policy can target the same chat as fallback delivery.
        const embeddedRunParams: Parameters<CronEmbeddedRuntime["runCronEmbeddedAgent"]>[0] = {
          ...buildCommonRunParams(),
          cleanupBundleMcpOnRunEnd: params.usesDetachedRunSession,
          allowGatewaySubagentBinding: true,
          messageTo: params.resolvedDelivery.to,
          messageThreadId: params.resolvedDelivery.threadId,
          currentChannelId,
          agentDir: params.agentDir,
          provider: providerOverride,
          agentHarnessRuntimeOverride: sessionRuntimeOverride,
          // Same capability the reply path and agent command prepare: harness-native effort lists
          // (Codex `max`) reach the runtime model only through it.
          modelThinkingCapability: prepareModelRunCapabilities(
            [thinkingCatalog, []],
            [providerOverride, modelOverride, candidateRuntime],
          ).modelThinkingCapability,
          requestedRouteResolution: "resolved",
          modelFallbacksOverride: runOptions.modelFallbacksOverride,
          resolvedModelSelection: runOptions.resolvedModelSelection,
          cyberAccessProgram,
          authProfileId: runOptions.authProfileId ?? params.liveSelection.authProfileId,
          authProfileIdSource: runOptions.authProfileId
            ? "user"
            : params.liveSelection.authProfileIdSource,
          ...inference?.runParams(providerOverride),
          // Cron keeps overload failures local while sharing real credential failures.
          authProfileFailurePolicy: runOptions.authProfileFailurePolicy ?? "local_transient",
          verboseLevel: params.resolvedVerboseLevel,
          runTimeoutOverrideMs: params.runTimeoutOverrideMs,
          toolsAllow: params.agentPayload?.toolsAllow,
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
    })
      .catch((error: unknown) => {
        params.lifecycle.capture("error", error);
        throw error;
      })
      .finally(() => {
        cronRunExecSource.dispose();
      });
    const terminal = resolveDeferredLifecycleTerminal(
      fallbackResult.result,
      params.lifecycle.getDeferredError(),
    );
    const executionError =
      terminal.error ??
      (fallbackResult.result.meta.error || fallbackResult.outcome === "exhausted"
        ? "Agent run failed"
        : undefined);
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
