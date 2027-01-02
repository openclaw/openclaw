import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { sanitizeForLog } from "../../../packages/terminal-core/src/ansi.js";
import { buildTerminalAgentRunFailureReplyPayload } from "../../auto-reply/reply/agent-runner-failure-reply.js";
import { applyModelRuntimeDirective } from "../../auto-reply/reply/directive-handling.model-runtime.js";
import type { ThinkingCatalogEntry } from "../../auto-reply/thinking.shared.js";
import { resolveSessionAuthProfileOverrideSource } from "../../config/sessions/auth-profile-override-provenance.js";
import { resolveSessionLimitSource } from "../../config/sessions/session-entry-provenance.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  buildAgentHookContextChannelFields,
  buildAgentHookContextIdentityFields,
} from "../../plugins/hook-agent-context.js";
import { isCronSessionKey } from "../../routing/session-key.js";
import { resolveSessionPinnedHarnessId } from "../../sessions/agent-harness-session-key.js";
import {
  MODEL_SELECTION_LOCKED_MESSAGE,
  ModelSelectionLockedError,
  isModelSelectionLocked,
} from "../../sessions/model-overrides.js";
import { getCurrentSessionControllerOwner } from "../../sessions/session-controller.lifecycle.js";
import { createTrajectoryRuntimeRecorder } from "../../trajectory/runtime.js";
import { resolveMessageChannel } from "../../utils/message-channel.js";
import { buildAgentRunTerminalOutcomeFromLifecycleEvent } from "../agent-run-terminal-outcome.js";
import { OPENCLAW_AGENT_RUNTIME_ID } from "../agent-runtime-id.js";
import {
  clearAutoFallbackPrimaryProbeSelection,
  entryMatchesAutoFallbackPrimaryProbe,
  markAutoFallbackPrimaryProbe,
} from "../agent-scope.js";
import { isExplicitCliSelection } from "../embedded-agent-runner/run-entry-runtime.js";
import { buildRunEntryTerminal } from "../embedded-agent-runner/run-entry-terminal.js";
import {
  runEmbeddedAgentEntry,
  type EmbeddedAgentRunEntryTerminal,
} from "../embedded-agent-runner/run-entry.js";
import { createDeferredEmbeddedRunLifecycleManager } from "../embedded-agent-runner/run/deferred-lifecycle-owner.js";
import { resolveFastModeState } from "../fast-mode.js";
import { prepareInternalSessionEffectsSession } from "../internal-session-effects.js";
import { LiveSessionModelSwitchError } from "../live-model-switch.js";
import {
  getGeneratedMediaTaskIdsForSessionKey,
  hasNewGeneratedMediaTaskForSessionKey,
} from "../media-generation-activity.js";
import { findModelInCatalog } from "../model-catalog-lookup.js";
import {
  isTranscriptContinuationUnsupportedError,
  type TranscriptContinuationUnsupportedError,
} from "../model-fallback-transcript-error.js";
import { resolveEffectiveModelFallbacks } from "../model-selection-config.js";
import { createModelVisibilityPolicy } from "../model-visibility-policy.js";
import {
  AGENT_RUN_RESTART_ABORT_STOP_REASON,
  createAgentRunDeadlineError,
  createAgentRunRestartAbortError,
  isAgentRunRestartAbortReason,
  resolveAgentRunErrorLifecycleFields,
} from "../run-termination.js";
import { resolveSessionSpeedModelRef } from "../session-model-ref.js";
import { resolveSessionRuntimeOverrideForProvider } from "../session-runtime-compat.js";
import { measureAgentStartup } from "../startup-timing.js";
import { isSubagentSessionFromEntry } from "../subagents/spawn/subagent-depth-policy.js";
import { normalizeThinkingCatalogProviders } from "../thinking-runtime.js";
import { resolveCommandAuthProfileSelection } from "./attempt-auth-selection.js";
import {
  createAgentAttemptLifecycleCallbacks,
  resetAgentAttemptLifecycle,
  type AgentAttemptLifecycleState,
} from "./attempt-callbacks.js";
import { persistAgentSession } from "./attempt-execution.shared.js";
import type { AgentAttemptParams, CommandMaintenanceProfiles } from "./attempt-execution.types.js";
import { createCommandCompactionAccounting } from "./compaction-accounting.js";
import { createAgentCommandLifecycle, resolveAgentRunFailureNotice } from "./lifecycle.js";
import {
  markRunNeverStarted,
  shouldReportPreStartFailure,
} from "./run-embedded-attempt-pre-start.js";
import type { RunEmbeddedAgentAttemptParams } from "./run-embedded-attempt.types.js";
import {
  loadAttemptExecutionRuntime,
  loadAgentRunnerMemoryRuntime,
  type AgentAttemptResult,
} from "./runtime-loaders.js";
import {
  prepareCommandUserTurnTranscript,
  resolveInternalSessionEffectsSource,
} from "./session-helpers.js";
const log = createSubsystemLogger("agents/agent-command");
const MAX_LIVE_SWITCH_RETRIES = 5;

/**
 * A typed transcript rejection that escapes the embedded entry can arrive
 * wrapped, for example as an AggregateError raised by failed requester
 * settlement, or behind a bounded cause chain. Resolve the typed instance so
 * the verbatim rejection outranks generic shared failure copy at the
 * terminal instead of being flattened into rate-limit diagnostics.
 */
function resolveTranscriptRejectionDeep(
  error: unknown,
): TranscriptContinuationUnsupportedError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current; depth += 1) {
    if (isTranscriptContinuationUnsupportedError(current)) {
      return current;
    }
    const aggregate = current as { errors?: unknown[] } | null | undefined;
    if (Array.isArray(aggregate?.errors)) {
      const inner = aggregate.errors.find((candidate) =>
        isTranscriptContinuationUnsupportedError(candidate),
      );
      if (inner) {
        return inner;
      }
    }
    current = (current as { cause?: unknown } | null | undefined)?.cause;
  }
  return undefined;
}

export async function runEmbeddedAgentAttempt(params: RunEmbeddedAgentAttemptParams) {
  const { isSubagentLane, runTimeoutOverrideMs } = params.prepared;
  if (!isSubagentLane || !runTimeoutOverrideMs || runTimeoutOverrideMs === MAX_TIMER_TIMEOUT_MS) {
    return runCommandAttempts(params);
  }
  const startedAt = Date.now();
  const controller = new AbortController();
  const parent = params.opts.abortSignal;
  const abortSignal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const expire = () => controller.abort(createAgentRunDeadlineError());
  const timer = setTimeout(expire, runTimeoutOverrideMs);
  timer.unref();
  const remaining = () => {
    const ms = startedAt + runTimeoutOverrideMs - Date.now();
    if (ms <= 0) {
      expire();
    }
    abortSignal.throwIfAborted();
    return Math.min(ms, runTimeoutOverrideMs);
  };
  try {
    return await runCommandAttempts(
      { ...params, opts: { ...params.opts, abortSignal } },
      { startedAt, remaining },
    );
  } finally {
    clearTimeout(timer);
  }
}

async function runCommandAttempts(
  params: RunEmbeddedAgentAttemptParams,
  deadline?: { startedAt: number; remaining: () => number },
) {
  const {
    cfg,
    body,
    transcriptBody,
    sessionId,
    sessionKey,
    sessionStore,
    storePath,
    sessionAgentId,
    workspaceDir,
    cwd,
    agentDir,
    runId,
    pluginsEnabled,
    manifestMetadataSnapshot,
    modelManifestContext,
    normalizedSpawned,
    isNewSession,
    timeoutMs,
    runTimeoutOverrideMs,
  } = params.prepared;
  const { runContext, skillsSnapshot, resolvedVerboseLevel } = params.embeddedSessionState;
  const {
    defaultProvider,
    defaultModel,
    configuredDefaultAuthProfileId,
    hasExplicitRunOverride,
    storedProviderOverride,
    autoFallbackPrimaryProbe,
    immutableThinkLevel,
    sessionFile,
  } = params.modelSelection;
  const resolveConfiguredAuthProfileId = (provider: string, model: string) =>
    provider === defaultProvider && model === defaultModel
      ? configuredDefaultAuthProfileId
      : undefined;
  let {
    provider,
    model,
    providerForAuthProfileValidation,
    sessionEntryForAttempt,
    storedModelOverride,
    storedModelOverrideSource,
    hasStoredAutoFallbackProvenance,
    effectiveTurnThinkLevel,
  } = params.modelSelection;
  const recoveryModel = params.prepared.commandRuntimeContext?.nativeRecoveryModel;
  const recoveryRouteChanged =
    "The child model or runtime changed. Check the task before continuing.";
  const thinkingCatalog = params.modelSelection.thinkingCatalog;
  let effectiveTurnThinkingCatalog: ThinkingCatalogEntry[] | undefined = thinkingCatalog;
  let sessionEntry = params.sessionEntry;
  let lifecycleGeneration = params.lifecycleGeneration;

  const sessionEffectsSource = resolveInternalSessionEffectsSource({
    agentId: sessionAgentId,
    sessionId,
    sessionKey,
    storePath,
  });
  const internalSessionTarget = params.suppressVisibleSessionEffects
    ? await prepareInternalSessionEffectsSession({
        agentId: sessionAgentId,
        cwd: cwd ?? workspaceDir,
        runId,
        source: sessionEffectsSource,
        storePath,
      })
    : undefined;
  params.trackInternalModelRunTarget(internalSessionTarget);
  let attemptSessionTarget = internalSessionTarget ?? sessionEffectsSource;
  const attemptSessionFile = internalSessionTarget?.sessionFile ?? sessionFile;

  const startedAt = deadline?.startedAt ?? Date.now();
  const attemptLifecycleState: AgentAttemptLifecycleState = {
    lifecycleFinishing: false,
    lifecycleEnded: false,
  };
  let executionStarted = false;
  const goalUsage = params.goalUsage ?? {};
  const attemptLifecycleCallbacks = createAgentAttemptLifecycleCallbacks(
    attemptLifecycleState,
    () => {
      executionStarted = true;
    },
  );
  const { suppressUserTurnPersistence, userTurnTranscriptRecorder } =
    prepareCommandUserTurnTranscript(params, internalSessionTarget, sessionEntry, runContext);
  const lifecycle = createAgentCommandLifecycle({
    runId,
    lifecycleGeneration: () => lifecycleGeneration,
    startedAt,
    abortSignal: params.opts.abortSignal,
    state: attemptLifecycleState,
  });
  const attemptExecutionRuntime = await measureAgentStartup(
    "attempt-runtime-import",
    () => loadAttemptExecutionRuntime(),
    { config: cfg },
  );
  const messageChannel = resolveMessageChannel(
    runContext.messageChannel,
    params.opts.replyChannel ?? params.opts.channel,
  );

  let result: AgentAttemptResult;
  const compactionAccounting = createCommandCompactionAccounting({
    sessionStore,
    persistCounts:
      !params.suppressVisibleSessionEffects && !params.preserveUserFacingSessionModelState,
    onDurableFact: (fact) => {
      attemptSessionTarget = fact.target;
      params.trackInternalModelRunTarget(fact.target);
      params.onCompactionAccounting?.(fact);
    },
    refreshSessionEntry: (key) => {
      sessionEntry = sessionStore?.[key] ?? sessionEntry;
      sessionEntryForAttempt = sessionEntry;
    },
  });
  let maintenanceProfiles: CommandMaintenanceProfiles | undefined;
  let fallbackProvider = provider;
  let fallbackModel = model;
  let fallbackExhausted = false;
  let terminal: EmbeddedAgentRunEntryTerminal;
  let liveSwitchRetries = 0;
  let autoFallbackPrimaryProbeInterruptedByLiveSwitch = false;
  const fastModeStartedAtMs = Date.now();
  const assertTrajectoryCurrent = () => {
    params.opts.abortSignal?.throwIfAborted();
    params.preparedRunAdmission.assertSourceCurrent();
  };
  assertTrajectoryCurrent();
  const fallbackTrajectoryRecorder = await createTrajectoryRuntimeRecorder({
    cfg,
    runId,
    sessionId: attemptSessionTarget?.sessionId ?? sessionId,
    sessionKey: attemptSessionTarget?.sessionKey ?? sessionKey,
    sessionFile: attemptSessionFile,
    sessionTarget: attemptSessionTarget,
    assertCommitAllowed: assertTrajectoryCurrent,
    provider,
    modelId: model,
    workspaceDir,
  });
  assertTrajectoryCurrent();
  const deferredLifecycle = createDeferredEmbeddedRunLifecycleManager({
    runId,
    agentId: sessionAgentId,
    sessionId,
    sessionKey,
    sessionFile: attemptSessionFile,
    abortSignal: params.opts.abortSignal,
  });
  const logicalTurnOpts = { ...params.opts, abortSignal: deferredLifecycle.signal };
  const turnWatchdog = getCurrentSessionControllerOwner()?.watchdog;
  let boundaryMemoryFlushFailed = false;
  const beforeRecoveryCompaction: AgentAttemptParams["beforeRecoveryCompaction"] = async (
    recovery,
  ) => {
    if (boundaryMemoryFlushFailed) {
      return "skipped: already failed this turn";
    }
    assertTrajectoryCurrent();
    const [{ createCommandMaintenanceFollowup, readCommandMemoryCheckpointSessionEntry }, memory] =
      await Promise.all([import("./maintenance.js"), loadAgentRunnerMemoryRuntime()]);
    const entry = await readCommandMemoryCheckpointSessionEntry({
      agentId: sessionAgentId,
      sessionKey,
      storePath,
      sessionStore,
      sessionEntry,
      sessionId: recovery.sessionId,
      assertCurrent: assertTrajectoryCurrent,
    });
    if (!entry) {
      return "skipped: source session changed";
    }
    assertTrajectoryCurrent();
    boundaryMemoryFlushFailed = true;
    const flushed = await memory.runMemoryFlushIfNeeded({
      cfg,
      followupRun: createCommandMaintenanceFollowup({
        prepared: params.prepared,
        sessionEntry: entry,
        embeddedSessionState: params.embeddedSessionState,
        provider: recovery.provider,
        model: recovery.model,
        thinkLevel: effectiveTurnThinkLevel,
        thinkingCatalog: effectiveTurnThinkingCatalog,
        fastMode: params.opts.fastMode,
        profiles: {
          authProfileId: recovery.authProfileId,
          authProfileIdSource: recovery.authProfileIdSource,
          sessionUserProfileId: maintenanceProfiles?.sessionUserProfileId,
        },
        senderIsOwner: params.opts.senderIsOwner,
        operatorAuthority: params.opts.operatorAuthority,
      }),
      recoveryContextTokenBudget: recovery.contextTokenBudget,
      preflightAdmission: recovery.preflightAdmission,
      onlyAccount: recovery.onlyAccount,
      servedSpeed: recovery.servedSpeed,
      reuseChatPrompt: recovery.reuseChatPrompt,
      defaultModel: recovery.model,
      resolvedVerboseLevel: resolvedVerboseLevel ?? "off",
      sessionEntry: entry,
      sessionStore: sessionKey ? { [sessionKey]: entry } : undefined,
      sessionKey,
      runtimePolicySessionKey: params.opts.runtimePolicySessionKey,
      storePath,
      watchdog: turnWatchdog,
      abortSignal: logicalTurnOpts.abortSignal,
      attemptSignal: recovery.signal,
      opts: { runId },
    });
    boundaryMemoryFlushFailed = ["failed", "exhausted"].includes(flushed.outcome);
    return flushed.outcome;
  };
  let liveSwitchMediaTaskIds: ReadonlySet<string> = new Set();
  let attemptMediaTaskIds = liveSwitchMediaTaskIds;
  const currentAttemptCommittedCronMedia = () =>
    hasNewGeneratedMediaTaskForSessionKey(sessionKey, attemptMediaTaskIds, sessionAgentId);
  const resolveAttemptSelection = (
    providerOverride: string,
    modelOverride: string,
    configuredFallbackProfileId?: string,
  ) => {
    // Returning from a primary probe restores both the fallback's saved pin and its provider.
    const resumesFallback =
      autoFallbackPrimaryProbe &&
      !autoFallbackPrimaryProbeInterruptedByLiveSwitch &&
      providerOverride === autoFallbackPrimaryProbe.fallbackProvider &&
      !(
        providerOverride === autoFallbackPrimaryProbe.provider &&
        modelOverride === autoFallbackPrimaryProbe.model
      );
    return {
      cfg,
      workspaceDir,
      pluginsEnabled,
      ...(manifestMetadataSnapshot ? { metadataSnapshot: manifestMetadataSnapshot } : {}),
      providerOverride,
      modelOverride,
      sessionEntry: resumesFallback ? sessionEntry : sessionEntryForAttempt,
      authProfileProvider: resumesFallback ? providerOverride : providerForAuthProfileValidation,
      configuredAuthProfileId:
        configuredFallbackProfileId ??
        resolveConfiguredAuthProfileId(providerOverride, modelOverride),
    };
  };
  // The CLI lock and dispatch must use the same account. Auth order alone can
  // point at a CLI even when the configured primary selects the API, or vice versa.
  const resolveAuthProfileId = (...candidate: Parameters<typeof resolveAttemptSelection>) =>
    resolveCommandAuthProfileSelection(resolveAttemptSelection(...candidate))?.id;
  const parentChatCompletion =
    params.opts.trustedInternalHandoff?.kind === "subagent-completion" &&
    params.preserveUserFacingSessionModelState &&
    !params.opts.privateCompletion &&
    !params.suppressVisibleSessionEffects &&
    !params.opts.modelRun &&
    params.opts.promptMode !== "none" &&
    !params.prepared.isSubagentLane &&
    !isCronSessionKey(sessionKey) &&
    !isSubagentSessionFromEntry(sessionKey ?? "", sessionEntry) &&
    !hasExplicitRunOverride;
  for (;;) {
    try {
      liveSwitchMediaTaskIds = getGeneratedMediaTaskIdsForSessionKey(sessionKey, sessionAgentId);
      const spawnedBy =
        normalizedSpawned.spawnedBy ?? resolveSessionLimitSource(sessionEntry).sessionKey;
      const speedModel = resolveSessionSpeedModelRef(cfg, sessionEntry, sessionAgentId) ?? {
        provider,
        model,
      };
      const pinnedHarnessId = resolveSessionPinnedHarnessId(sessionEntryForAttempt);
      const resolveRuntimeOverride = (candidateProvider: string) =>
        resolveSessionRuntimeOverrideForProvider({
          provider: candidateProvider,
          entry: sessionEntryForAttempt,
          cfg,
        });
      const modelSelectionLocked =
        Boolean(recoveryModel) ||
        isModelSelectionLocked(sessionEntry) ||
        (parentChatCompletion &&
          isExplicitCliSelection({
            config: cfg,
            agentId: sessionAgentId,
            provider,
            model,
            modelOverrideSource: storedModelOverrideSource,
            runtimeOverrideSource: sessionEntryForAttempt?.agentRuntimeOverrideSource,
            authProfileId: resolveAuthProfileId(provider, model),
            sessionRuntimeOverride: resolveRuntimeOverride(provider),
            pinnedHarnessId,
          }));
      const effectiveFallbacksOverride = resolveEffectiveModelFallbacks({
        cfg,
        agentId: sessionAgentId,
        sessionKey,
        selectedModel: { provider, model },
        selectionContext: parentChatCompletion ? "chat" : undefined,
        modelSelectionLocked,
        modelFallbacksOverride: params.opts.modelFallbacksOverride,
        hasSessionModelOverride:
          hasExplicitRunOverride || Boolean(storedProviderOverride || storedModelOverride),
        modelOverrideSource: hasExplicitRunOverride ? "user" : storedModelOverrideSource,
        subagentSpawnLineage: (sessionEntry?.spawnDepth ?? 0) > 0,
        hasAutoFallbackProvenance:
          (!hasExplicitRunOverride ||
            params.prepared.commandRuntimeContext?.nativeSubagentLaunch) &&
          hasStoredAutoFallbackProvenance,
      });

      const fallbackRuntimeState: { originRuntime?: "cli" | "embedded" } = {};
      attemptMediaTaskIds = liveSwitchMediaTaskIds;
      const fallbackResult = await runEmbeddedAgentEntry<AgentAttemptResult>({
        preparedRunAdmission: params.preparedRunAdmission,
        goalUsage,
        ...(params.opts.privateCompletion === true ? { privateCompletion: true as const } : {}),
        modelResolve: {
          prompt: body,
          images: params.opts.images,
          cwd,
          modelSelectionLocked,
          context: {
            trigger: "user",
            ...buildAgentHookContextChannelFields({
              ...runContext,
              sessionKey,
              messageChannel,
              messageProvider: params.opts.messageProvider ?? messageChannel,
              messageTo: params.opts.replyTo ?? params.opts.to,
              agentAccountId: runContext.accountId,
            }),
            ...buildAgentHookContextIdentityFields({ ...runContext, trigger: "user" }),
          },
        },
        selection: {
          cfg,
          provider,
          model,
          sessionEntry:
            params.suppressVisibleSessionEffects || params.preserveUserFacingSessionModelState
              ? undefined
              : sessionEntryForAttempt,
          requestedRouteResolution: params.modelSelection.requestedRouteResolution,
          agentDir,
          fallbacksOverride: effectiveFallbacksOverride,
          cyberAccessProgram: sessionEntryForAttempt?.cyberAccessProgram,
          resolveConfiguredAuthProfileId,
          pinnedHarnessId,
          userLockedAuthProfileId:
            resolveSessionAuthProfileOverrideSource(sessionEntryForAttempt) === "user"
              ? sessionEntryForAttempt?.authProfileOverride
              : undefined,
          ...modelManifestContext,
        },
        thinking: {
          pinnedLevel: immutableThinkLevel,
          catalog: thinkingCatalog,
          configuredCatalog: params.prepared.configuredThinkingCatalog,
          preparedModelProfile: params.modelSelection.preparedModelProfile,
          loadCatalog: async (candidateProvider, candidateModel, agentRuntime) => {
            if (pluginsEnabled) {
              const { loadProviderScopedThinkingCatalog } =
                await import("../model-catalog.runtime.js");
              const runtimeCatalog = normalizeThinkingCatalogProviders(
                await loadProviderScopedThinkingCatalog({
                  config: cfg,
                  provider: candidateProvider,
                  model: candidateModel,
                  agentRuntime,
                  agentId: sessionAgentId,
                  workspaceDir,
                }),
              );
              if (findModelInCatalog(runtimeCatalog, candidateProvider, candidateModel)) {
                return createModelVisibilityPolicy({
                  cfg,
                  catalog: runtimeCatalog,
                  defaultProvider,
                  ...(defaultModel
                    ? { defaultModel: { provider: defaultProvider, model: defaultModel } }
                    : {}),
                  agentId: sessionAgentId,
                  allowManifestNormalization: true,
                  allowPluginNormalization: true,
                  ...modelManifestContext,
                }).catalog;
              }
            }
            return params.modelSelection.loadDeferredThinkingCatalog?.() ?? [];
          },
        },
        identity: {
          runId,
          agentId: sessionAgentId,
          sessionId,
          sessionKey: sessionKey ?? sessionId,
          sessionLifecycleRevision: sessionEntry?.lifecycleRevision ?? null,
        },
        harness: {
          workspaceDir,
          sessionKey,
          preparation: { kind: "direct" },
          resolveRuntimeOverride,
          resolveAuthProfileId,
        },
        behavior: {
          kind: "command-rpc",
          hasCommittedSideEffect: currentAttemptCommittedCronMedia,
        },
        sessionOverride: {
          kind: "reconcile-completed",
          reconcile: async ({ provider: winnerProvider, model: winnerModel }) => {
            if (
              !autoFallbackPrimaryProbe ||
              autoFallbackPrimaryProbeInterruptedByLiveSwitch ||
              !sessionEntry ||
              !sessionStore ||
              !sessionKey ||
              isModelSelectionLocked(sessionEntry) ||
              params.suppressVisibleSessionEffects ||
              params.preserveUserFacingSessionModelState ||
              !entryMatchesAutoFallbackPrimaryProbe(sessionEntry, autoFallbackPrimaryProbe) ||
              winnerProvider !== autoFallbackPrimaryProbe.provider ||
              winnerModel !== autoFallbackPrimaryProbe.model
            ) {
              return;
            }
            const nextSessionEntry = { ...sessionEntry };
            clearAutoFallbackPrimaryProbeSelection(nextSessionEntry);
            sessionEntry = await persistAgentSession({
              agentId: sessionAgentId,
              sessionStore,
              sessionKey,
              storePath,
              initialEntry: sessionEntry,
              entry: nextSessionEntry,
              shouldPersist: (current) =>
                Boolean(
                  current &&
                  entryMatchesAutoFallbackPrimaryProbe(current, autoFallbackPrimaryProbe),
                ),
            });
          },
        },
        abortSignal: deferredLifecycle.signal,
        onFallbackStep: (step) => {
          emitAgentEvent({
            runId,
            lifecycleGeneration,
            ...(sessionKey ? { sessionKey } : {}),
            stream: "lifecycle",
            data: { phase: "fallback_step", ...step },
          });
          fallbackTrajectoryRecorder?.recordEvent("model.fallback_step", step);
        },
        runCandidate: async (providerOverride, modelOverride, runOptions) => {
          deadline?.remaining();
          if (
            recoveryModel &&
            (providerOverride + "/" + modelOverride !== recoveryModel ||
              runOptions.route.kind !== "embedded" ||
              runOptions.plan.runtime !== OPENCLAW_AGENT_RUNTIME_ID)
          ) {
            throw new ModelSelectionLockedError(recoveryRouteChanged);
          }
          const candidateAccounting = compactionAccounting.beginCandidate();
          maintenanceProfiles = undefined;
          attemptMediaTaskIds = getGeneratedMediaTaskIdsForSessionKey(sessionKey, sessionAgentId);
          resetAgentAttemptLifecycle(attemptLifecycleState);
          const isAutoFallbackPrimaryProbeCandidate =
            autoFallbackPrimaryProbe &&
            providerOverride === autoFallbackPrimaryProbe.provider &&
            modelOverride === autoFallbackPrimaryProbe.model;
          const attemptSelection = resolveAttemptSelection(
            providerOverride,
            modelOverride,
            runOptions.authProfileId,
          );
          if (isAutoFallbackPrimaryProbeCandidate) {
            markAutoFallbackPrimaryProbe({ probe: autoFallbackPrimaryProbe, sessionKey });
          }
          await params.opts.onActiveModelSelected?.({
            provider: providerOverride,
            model: modelOverride,
          });
          const fastModeState = resolveFastModeState({
            cfg,
            provider: providerOverride,
            model: modelOverride,
            agentId: sessionAgentId,
            sessionEntry,
            sessionModel: speedModel,
          });
          const fastMode = params.opts.fastMode ?? fastModeState.requestMode;
          const { plan } = runOptions;
          effectiveTurnThinkLevel = plan.thinkLevel;
          effectiveTurnThinkingCatalog = plan.thinkingCatalog;
          try {
            const budget = deadline?.remaining();
            const candidateResult = await attemptExecutionRuntime.runAgentAttempt({
              ...runOptions,
              ...(recoveryModel
                ? {
                    agentHarnessRuntimeOverride: OPENCLAW_AGENT_RUNTIME_ID,
                    modelSelectionLocked: true,
                  }
                : {}),
              preparedRunAdmission: params.preparedRunAdmission,
              ...attemptSelection,
              preparedModelProfile: plan.preparedModelProfile,
              modelHasVision: plan.modelHasVision,
              modelThinkingCapability: plan.modelThinkingCapability,
              beforeRecoveryCompaction,
              modelFallbacksOverride: runOptions.modelFallbacksOverride,
              originalProvider: provider,
              sessionId: attemptSessionTarget?.sessionId ?? sessionId,
              sessionKey,
              ...(attemptSessionTarget ? { sessionTarget: attemptSessionTarget } : {}),
              sessionAgentId,
              sessionFile: attemptSessionFile,
              cwd,
              body,
              transcriptBody,
              preserveCliSessionBinding: params.preserveUserFacingSessionModelState,
              resolvedThinkLevel: plan.thinkLevel,
              thinkingExplicit: plan.thinkingExplicit,
              thinkingTurnExplicit:
                !runOptions.isFallbackRetry &&
                normalizeProviderId(providerOverride) === normalizeProviderId(provider) &&
                modelOverride === model &&
                params.modelSelection.strictPrimaryThinking === true,
              fastMode,
              fastModeStartedAtMs,
              fastModeAutoOnSeconds:
                fastMode === "auto"
                  ? (params.opts.fastModeAutoOnSeconds ?? fastModeState.fastAutoOnSeconds)
                  : fastModeState.fastAutoOnSeconds,
              timeoutMs: budget ?? timeoutMs,
              runTimeoutOverrideMs: budget ?? runTimeoutOverrideMs,
              runId,
              lifecycleGeneration,
              opts: logicalTurnOpts,
              runContext,
              spawnedBy,
              messageChannel,
              skillsSnapshot,
              resolvedVerboseLevel,
              agentDir,
              sessionStore: params.suppressVisibleSessionEffects ? undefined : sessionStore,
              storePath: params.suppressVisibleSessionEffects ? undefined : storePath,
              pluginGeneration: params.prepared.commandRuntimeContext?.pluginGeneration,
              sessionHasHistory:
                !isNewSession ||
                (await attemptExecutionRuntime.sessionTranscriptHasContent(
                  attemptSessionTarget,
                  deferredLifecycle.signal,
                )),
              fallbackRuntimeState,
              suppressPromptPersistenceOnRetry:
                suppressUserTurnPersistence ||
                userTurnTranscriptRecorder.hasPersisted() ||
                userTurnTranscriptRecorder.isBlocked(),
              userTurnTranscriptRecorder,
              onCompactionAccounting: candidateAccounting.observe,
              onSuccessfulAuthProfile: (selection) => {
                maintenanceProfiles = selection;
              },
              onLifecycleGenerationChanged: (nextLifecycleGeneration) => {
                lifecycleGeneration = nextLifecycleGeneration;
                params.onLifecycleGenerationChanged(nextLifecycleGeneration);
              },
              onAgentEvent: attemptLifecycleCallbacks.onAgentEvent,
              onAttemptStart: attemptLifecycleCallbacks.onAttemptStart,
              onAttemptTerminalReplaced: attemptLifecycleCallbacks.onAttemptTerminalReplaced,
              emitLifecycleStart: () => lifecycle.emitStart(),
              deferTerminalLifecycle: true,
              deferredLifecycle,
            });
            deadline?.remaining();
            return candidateResult;
          } finally {
            await candidateAccounting.finish(sessionEntry);
          }
        },
      });
      deadline?.remaining();
      result = fallbackResult.result;
      terminal = fallbackResult.terminal;
      if (isAgentRunRestartAbortReason(params.opts.abortSignal?.reason)) {
        throw params.opts.abortSignal?.reason;
      }
      if (terminal.outcome.stopReason === AGENT_RUN_RESTART_ABORT_STOP_REASON) {
        throw createAgentRunRestartAbortError();
      }
      fallbackProvider = fallbackResult.provider;
      fallbackModel = fallbackResult.model;
      fallbackExhausted = fallbackResult.outcome === "exhausted";
      await fallbackResult.settleSessionOverride();
      if (fallbackResult.attempts.length > 0 && result.meta.agentMeta) {
        result.meta.agentMeta.fallbackAttempts = fallbackResult.attempts;
      }
      // The runner drops a typed transcript rejection when the exhaustion result
      // is a provider refusal; it returns the typed handle on the run result
      // (attempts stringify errors), and we keep it on attempt state so the
      // terminal error renders the rejection verbatim instead of generic
      // shared failure copy.
      const settledTranscriptRejection =
        fallbackResult.transcriptRejection ??
        [...fallbackResult.attempts]
          .toReversed()
          .find((attempt) => isTranscriptContinuationUnsupportedError(attempt.error))?.error;
      if (isTranscriptContinuationUnsupportedError(settledTranscriptRejection)) {
        attemptLifecycleState.transcriptRejection = settledTranscriptRejection;
      }
      if (!fallbackExhausted) {
        lifecycle.emitFinishing(terminal);
      }
      break;
    } catch (caught) {
      let err =
        deadline && params.opts.abortSignal?.aborted ? params.opts.abortSignal.reason : caught;
      const caughtRejection = resolveTranscriptRejectionDeep(err);
      if (caughtRejection) {
        attemptLifecycleState.transcriptRejection = caughtRejection;
      }
      if (!executionStarted && shouldReportPreStartFailure(params, err)) {
        const message = err instanceof Error ? err.message : "Agent run failed";
        try {
          assertTrajectoryCurrent();
          deferredLifecycle.signal.throwIfAborted();
          attemptLifecycleState.lifecycleError = message;
          result = {
            payloads: [
              buildTerminalAgentRunFailureReplyPayload({
                replyExpectation: "required",
                visibleReplyDelivered: false,
              }),
            ],
            meta: {
              durationMs: Date.now() - startedAt,
              stopReason: "error",
              providerStarted: false,
            },
          };
          terminal = buildRunEntryTerminal({
            result,
            outcome: buildAgentRunTerminalOutcomeFromLifecycleEvent({
              phase: "error",
              data: { ...result.meta, error: message },
            }),
            behavior: {
              kind: "command-rpc",
              hasCommittedSideEffect: currentAttemptCommittedCronMedia,
            },
            runId,
            requested: { provider, model },
            sessionId,
          });
          lifecycle.emitFinishing(terminal);
          break;
        } catch (admissionError) {
          err = admissionError;
        }
      }
      if (err instanceof LiveSessionModelSwitchError) {
        if (recoveryModel || isModelSelectionLocked(sessionEntry)) {
          const message = recoveryModel ? recoveryRouteChanged : MODEL_SELECTION_LOCKED_MESSAGE;
          lifecycle.emitBasicError(message);
          await fallbackTrajectoryRecorder?.flush();
          await deferredLifecycle.complete();
          throw new ModelSelectionLockedError(message);
        }
        if (
          hasNewGeneratedMediaTaskForSessionKey(sessionKey, liveSwitchMediaTaskIds, sessionAgentId)
        ) {
          await deferredLifecycle.complete();
          throw err;
        }
        liveSwitchRetries += 1;
        if (liveSwitchRetries > MAX_LIVE_SWITCH_RETRIES) {
          const retryLimitMessage = `Exceeded maximum live model switch retries (${MAX_LIVE_SWITCH_RETRIES})`;
          log.error(`Live session model switch in subagent run ${runId}: ${retryLimitMessage}`);
          lifecycle.emitBasicError("Agent run failed");
          await fallbackTrajectoryRecorder?.flush();
          await deferredLifecycle.complete();
          throw new Error(retryLimitMessage, { cause: caught });
        }
        hasStoredAutoFallbackProvenance = false;
        if (storedModelOverride || err.model !== model || err.provider !== provider) {
          storedModelOverride = err.model;
          storedModelOverrideSource = "user";
        }
        if (autoFallbackPrimaryProbe) {
          autoFallbackPrimaryProbeInterruptedByLiveSwitch = true;
        }
        provider = err.provider;
        model = err.model;
        providerForAuthProfileValidation = err.provider;
        if (sessionEntry) {
          sessionEntry = { ...sessionEntry };
          applyModelRuntimeDirective(
            sessionEntry,
            err.agentRuntimeOverride
              ? { kind: "set", runtime: err.agentRuntimeOverride }
              : { kind: "clear" },
          );
          sessionEntry.authProfileOverride = err.authProfileId;
          sessionEntry.authProfileOverrideSource = err.authProfileId
            ? err.authProfileIdSource
            : undefined;
          sessionEntry.authProfileOverrideCompactionCount = undefined;
          sessionEntryForAttempt = sessionEntry;
        }
        attemptLifecycleState.lifecycleEnded = false;
        log.info(
          `Live session model switch in subagent run ${runId}: switching to ${sanitizeForLog(err.provider)}/${sanitizeForLog(err.model)}`,
        );
        continue;
      }
      lifecycle.emitBasicError(err instanceof Error ? err : new Error("Agent run failed"), {
        ...resolveAgentRunErrorLifecycleFields(err, params.opts.abortSignal),
        ...(!executionStarted ? { executionStarted: false, providerStarted: false } : {}),
        ...resolveAgentRunFailureNotice(err, cfg),
      });
      await fallbackTrajectoryRecorder?.flush();
      await deferredLifecycle.complete();
      if (!executionStarted) {
        markRunNeverStarted(err, params.opts.abortSignal);
      }
      throw err;
    }
  }

  return {
    ...goalUsage,
    startedAt,
    result,
    fallbackProvider,
    fallbackModel,
    fallbackExhausted,
    provider,
    model,
    sessionEntry,
    lifecycleGeneration,
    effectiveTurnThinkLevel,
    effectiveTurnThinkingCatalog,
    maintenanceProfiles,
    compactionAccounting: compactionAccounting.fact,
    internalSessionTarget,
    attemptExecutionRuntime,
    messageChannel,
    suppressUserTurnPersistence,
    userTurnTranscriptRecorder,
    fallbackTrajectoryRecorder,
    deferredLifecycle,
    lifecycle,
    terminal,
  };
}
