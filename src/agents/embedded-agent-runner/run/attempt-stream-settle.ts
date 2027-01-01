import {
  acceptsAudioBlocks,
  PROVIDER_DEFERRED_TOOL_NAMES,
  type ProviderStreamOptions,
  PROVIDER_MODEL_INPUT,
  PROVIDER_STATE_SCOPE,
  PROVIDER_STATE_SOURCE,
} from "@openclaw/ai/provider-types";
import { isAnthropicServerToolClearingEnabled } from "@openclaw/ai/transports";
import type { ModelCompatConfig } from "../../../config/zod-schema.model-compat.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { withGuardedFetchBeforeRequest } from "../../../infra/net/fetch-request-authority.js";
import { createOpenAIServiceTierObservationWrapper } from "../../../llm/providers/stream-wrappers/openai-service-tier-observation.js";
import { createCodexNativeWebSearchWrapper } from "../../../llm/providers/stream-wrappers/openai.js";
import type { Model } from "../../../llm/types.js";
import { promptAudioInput } from "../../../media/prompt-image-input.js";
import { sessionMediaLocalRoots } from "../../../media/session-media-local-roots.js";
import type { ProviderRuntimePluginHandle } from "../../../plugins/provider-hook-runtime.js";
import { resolveProviderTextTransforms } from "../../../plugins/provider-runtime.js";
import { turnInputRecorders } from "../../../sessions/reply-operation-steered-input.js";
import { readRecordingDestination } from "../../../sessions/user-turn-transcript-admission.js";
import {
  toolGrantNames,
  readToolGrant,
  createExactToolMatcher,
} from "../../../shared/tool-grant.js";
import { resolveAdmittedRunActiveAssertion } from "../../admitted-run-context.js";
import type { AgentRunAttemptFailureSource } from "../../agent-run-terminal-outcome.js";
import { OPENCLAW_AGENT_RUNTIME_ID } from "../../agent-runtime-id.js";
import { projectAudioUploads, transcribeAudioUploads } from "../../audio-upload-fallback.js";
import type { NativeWebSearchToolPolicyParams } from "../../codex-native-web-search-core.js";
import type { subscribeEmbeddedAgentSession } from "../../embedded-agent-subscribe.js";
import { AgentHarnessPreflightError } from "../../harness/errors.js";
import { resolveImageSanitizationLimits } from "../../image-sanitization.js";
import { resolveSelectedModelCredential } from "../../model-auth-selected-credential.js";
import { applyAccountModelServiceTiers } from "../../model-catalog-service-tiers.js";
import { recordModelFallbackStop } from "../../model-fallback-stop.js";
import { resolveUltrafastFallback } from "../../model-fast-mode.js";
import {
  recordingMatchesAttempt,
  resolveAttemptProviderInput,
  mayReceiveOggVoiceNotes,
} from "../../model-input.js";
import { wrapStreamFnTextTransforms } from "../../plugin-text-transforms.js";
import { registerProviderStreamForModel } from "../../provider-stream.js";
import { resolveModelCallUrgency } from "../../run-trigger.js";
import type { SandboxContext } from "../../sandbox/types.js";
import { agentSessionDeferredToolNames } from "../../sessions/agent-session-types.js";
import type { AgentSession, SessionManager, SettingsManager } from "../../sessions/index.js";
import { withSessionManagerAppend } from "../../sessions/session-manager-append-admission.js";
import { sessionManagerReadTranscriptBranch } from "../../sessions/session-manager-view-types.js";
import { withPreparedSessionCapabilityRead } from "../../subagents/spawn/subagent-session-store.js";
import { isToolExecutionAllowed } from "../../tool-policy-shared.js";
import { hasNonzeroUsage, normalizeUsage } from "../../usage.js";
import { isRunnerAbortError } from "../abort.js";
import {
  isCacheTtlEligibleProvider,
  readLastCacheTtlTimestamp,
  resolvePromptCacheLifetimeMs,
} from "../cache-ttl.js";
import {
  applyExtraParamsToAgent,
  resolveAgentTransportOverride,
  resolveExplicitSettingsTransport,
  resolvePreparedExtraParams,
} from "../extra-params.js";
import { log } from "../logger.js";
import { createAttemptModelRequestTransformer } from "../model-request-hook.js";
import type { PromptCacheRequestObservation } from "../prompt-cache-request-observer.js";
import { resolveCacheRetention } from "../prompt-cache-retention.js";
import {
  type ProviderPromptState,
  readSettledTurnRequest,
  wrapStreamFnWithProviderPromptState,
} from "../provider-prompt-state.js";
import { applySessionForkRequest, applySettledTurnRequest } from "../session-fork-request.js";
import type { ToolResultPromptProjectionState } from "../session-prompt-state.js";
import {
  resolveEmbeddedAgentApiKey,
  resolveEmbeddedAgentBaseStreamFn,
  selectEmbeddedAgentStream,
} from "../stream-resolution.js";
import type { ProviderThinkLevel } from "../utils.js";
import { joinWithRunLivenessDeadline, RUN_LIVENESS_JOIN_TIMEOUT_MS } from "./abortable.js";
import { prepareEmbeddedAccessProgramGuard } from "./access-program.js";
import {
  buildContextEnginePromptCacheInfo,
  findCurrentAttemptAssistantMessage,
  findLatestUncompactedAttemptUsageSnapshot,
  resolvePromptCacheTouchTimestamp,
} from "./attempt-context-engine-helpers.js";
import type { UserTranscriptContext } from "./attempt-llm-boundary.types.js";
import type { AttemptNestedToolActivityState } from "./attempt-nested-tool-activity.js";
import { appendAttemptCacheTtlIfNeeded } from "./attempt-thread-helpers.js";
import { normalizeCompactionRecoveryTranscriptTail } from "./attempt-transcript-helpers.js";
import {
  hasActiveCompactionRetryWork,
  waitForCompactionRetryWithAggregateTimeout,
} from "./compaction-retry-aggregate-timeout.js";
import { selectCompactionTimeoutSnapshot } from "./compaction-timeout.js";
import { materializeProviderContext } from "./images.js";
import { wrapStreamFnWithMessageTransform } from "./message-transform-stream-wrapper.js";
import { promptImageSessionKey } from "./prompt-image-decisions.js";
import { wrapStreamFnWithProviderReviewContinuation } from "./provider-review-continuation.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

type EmbeddedAttemptSubscription = ReturnType<typeof subscribeEmbeddedAgentSession>;
type PromptCacheRetention = Parameters<typeof buildContextEnginePromptCacheInfo>[0]["retention"];
type WithOwnedTranscriptWrite = <T>(operation: () => Promise<T> | T) => Promise<T>;

export async function settleEmbeddedAttemptStream(input: {
  attempt: EmbeddedRunAttemptParams;
  activeSession: AgentSession;
  sessionManager: SessionManager;
  toolResultPromptProjectionState: ToolResultPromptProjectionState;
  withOwnedTranscriptWrite: WithOwnedTranscriptWrite;
  subscription: EmbeddedAttemptSubscription;
  state: {
    promptError: unknown;
    promptErrorSource: AgentRunAttemptFailureSource | null;
    yieldAborted: boolean;
  };
  readLifecycleState: () => {
    aborted: boolean;
    timedOut: boolean;
    timedOutDuringCompaction: boolean;
  };
  markTimedOutDuringCompaction: () => void;
  runAbortSignal: AbortSignal;
  isProbeSession: boolean;
  onBlockReplyFlush?: (payload: {
    reason: "pre_compaction";
    attemptAccepted: boolean;
  }) => Promise<void> | void;
  abortable: <T>(promise: Promise<T>) => Promise<T>;
  prePromptMessageCount: number;
  nestedToolActivityState: AttemptNestedToolActivityState;
  cache: {
    getObservation?: () => PromptCacheRequestObservation | undefined;
    retention: PromptCacheRetention;
    promptCacheTtl: unknown;
  };
  shouldFlushForContextEngine: boolean;
}) {
  const { attempt, activeSession, sessionManager, subscription, state } = input;

  const wasCompacting = activeSession.isCompacting;
  const snapshot = activeSession.messages.slice();
  const preCompactionSnapshot = wasCompacting ? null : snapshot;
  const preCompactionSessionId = activeSession.sessionId;
  const aggregateTimeoutMs = 60_000;

  try {
    if (input.onBlockReplyFlush) {
      const currentAssistant = findCurrentAttemptAssistantMessage({
        messagesSnapshot: snapshot,
        prePromptMessageCount: input.prePromptMessageCount,
      });
      const attemptAccepted =
        !state.promptError &&
        !input.readLifecycleState().aborted &&
        !input.readLifecycleState().timedOut &&
        !state.yieldAborted &&
        currentAssistant?.stopReason === "stop";
      await joinWithRunLivenessDeadline({
        joinWork: () => input.onBlockReplyFlush?.({ reason: "pre_compaction", attemptAccepted }),
        runAbortSignal: input.runAbortSignal,
        onTimeout: () => {
          log.warn(
            `block-reply flush did not settle within ${RUN_LIVENESS_JOIN_TIMEOUT_MS}ms; ` +
              `proceeding with settlement: runId=${attempt.runId}`,
          );
        },
      });
    }

    const compactionRetryWait = state.yieldAborted
      ? { timedOut: false }
      : await waitForCompactionRetryWithAggregateTimeout({
          waitForCompactionRetry: subscription.waitForCompactionRetry,
          abortable: input.abortable,
          aggregateTimeoutMs,
          isCompactionRetryStillActive: () =>
            hasActiveCompactionRetryWork({
              isCompactionInFlight: subscription.isCompactionInFlight(),
              isSessionStreaming: activeSession.isStreaming,
            }),
        });
    if (compactionRetryWait.timedOut) {
      input.markTimedOutDuringCompaction();
      if (!input.isProbeSession) {
        log.warn(
          `compaction retry aggregate timeout (${aggregateTimeoutMs}ms): ` +
            `proceeding with pre-compaction state runId=${attempt.runId} sessionId=${attempt.sessionId}`,
        );
      }
    }
  } catch (err) {
    if (!isRunnerAbortError(err)) {
      throw err;
    }
    if (!state.promptError) {
      state.promptError = err;
      state.promptErrorSource = "compaction";
    }
    if (!input.isProbeSession) {
      log.debug(`compaction wait aborted: runId=${attempt.runId} sessionId=${attempt.sessionId}`);
    }
  }

  const captureStreamSnapshot = () => {
    const { timedOutDuringCompaction } = input.readLifecycleState();
    const compactionOccurredThisAttempt = subscription.getCompactionCount() > 0;
    const snapshotSelection = selectCompactionTimeoutSnapshot({
      timedOutDuringCompaction,
      preCompactionSnapshot,
      preCompactionSessionId,
      currentSnapshot: activeSession.messages.slice(),
      currentSessionId: activeSession.sessionId,
    });
    if (timedOutDuringCompaction && !input.isProbeSession) {
      log.warn(
        `using ${snapshotSelection.source} snapshot: timed out during compaction ` +
          `runId=${attempt.runId} sessionId=${attempt.sessionId}`,
      );
    }
    const messagesSnapshot = snapshotSelection.messagesSnapshot;
    const lastAssistant = messagesSnapshot.findLast((message) => message.role === "assistant");
    const currentAttemptAssistant = findCurrentAttemptAssistantMessage({
      messagesSnapshot,
      prePromptMessageCount: input.prePromptMessageCount,
    });
    const currentAttemptCompletedAssistant = subscription.getCurrentAttemptAssistant();
    const attemptUsage = subscription.getUsageTotals();
    const transcriptUsageSnapshot = findLatestUncompactedAttemptUsageSnapshot({
      messagesSnapshot,
      prePromptMessageCount: input.prePromptMessageCount,
      compactionOccurred: compactionOccurredThisAttempt,
    });
    const completedAssistantUsage = normalizeUsage(currentAttemptCompletedAssistant?.usage);
    const lastCallUsage =
      subscription.getLastAssistantUsage() ??
      (hasNonzeroUsage(completedAssistantUsage)
        ? completedAssistantUsage
        : transcriptUsageSnapshot?.usage);
    const usageAssistant = hasNonzeroUsage(completedAssistantUsage)
      ? currentAttemptCompletedAssistant
      : transcriptUsageSnapshot?.assistant;
    const fallbackLastCacheTouchAt = readLastCacheTtlTimestamp(
      sessionManager,
      { provider: attempt.provider, modelId: attempt.modelId },
      attempt.promptCacheKeepWarm,
    );
    const lastCacheTouchAt = resolvePromptCacheTouchTimestamp({
      lastCallUsage,
      assistantTimestamp: usageAssistant?.timestamp,
      fallbackLastCacheTouchAt,
    });
    const cacheLifetimeMs =
      lastCacheTouchAt === null || compactionOccurredThisAttempt
        ? undefined
        : resolvePromptCacheLifetimeMs({
            model: attempt.model,
            route: { provider: attempt.provider, model: attempt.modelId },
            readBranch: () => sessionManager[sessionManagerReadTranscriptBranch](),
            retention: input.cache.retention,
            promptCacheTtl: input.cache.promptCacheTtl,
          });
    const promptCache = buildContextEnginePromptCacheInfo({
      retention: input.cache.retention,
      lastCallUsage,
      observation: input.cache.getObservation?.(),
      lastCacheTouchAt,
      expiresAt:
        lastCacheTouchAt !== null && cacheLifetimeMs !== undefined
          ? lastCacheTouchAt + cacheLifetimeMs
          : undefined,
    });
    return {
      compactionOccurredThisAttempt,
      messagesSnapshot,
      sessionIdUsed: snapshotSelection.sessionIdUsed,
      lastAssistant,
      currentAttemptAssistant,
      currentAttemptCompletedAssistant,
      attemptUsage,
      lastCallUsage,
      promptCache,
    };
  };

  let captured: ReturnType<typeof captureStreamSnapshot>;
  try {
    captured = await input.withOwnedTranscriptWrite(() =>
      withSessionManagerAppend(sessionManager, async () => {
        const { timedOutDuringCompaction } = input.readLifecycleState();
        const compactionOccurredThisAttempt = subscription.getCompactionCount() > 0;
        const cacheTtlCompat: ModelCompatConfig | undefined = attempt.model.compat;
        if (!attempt.inputAlreadyDelivered) {
          await appendAttemptCacheTtlIfNeeded({
            sessionManager,
            timedOutDuringCompaction,
            compactionOccurredThisAttempt,
            config: attempt.config,
            provider: attempt.provider,
            modelId: attempt.modelId,
            modelApi: attempt.model.api,
            modelRoute: {
              baseUrl: attempt.model.baseUrl,
              supportsPromptCacheKey: cacheTtlCompat?.supportsPromptCacheKey,
            },
            isCacheTtlEligibleProvider,
            toolResultPromptProjectionState: input.toolResultPromptProjectionState,
          });
        }

        if (timedOutDuringCompaction) {
          const removedEntries = await normalizeCompactionRecoveryTranscriptTail({
            activeSession,
            sessionManager,
          });
          if (removedEntries > 0 && !input.isProbeSession) {
            log.warn(
              `normalized compaction timeout transcript tail: removedEntries=${removedEntries} ` +
                `runId=${attempt.runId} sessionId=${attempt.sessionId}`,
            );
          }
        }

        const streamSnapshot = captureStreamSnapshot();

        if (
          state.promptError &&
          state.promptErrorSource === "prompt" &&
          !streamSnapshot.compactionOccurredThisAttempt &&
          !attempt.abortSignal?.aborted
        ) {
          try {
            await sessionManager.appendCustomEntryAsync("openclaw:prompt-error", {
              timestamp: Date.now(),
              runId: attempt.runId,
              sessionId: attempt.sessionId,
              provider: attempt.provider,
              model: attempt.modelId,
              api: attempt.model.api,
              error: formatErrorMessage(state.promptError),
            });
          } catch (entryErr) {
            attempt.abortSignal?.throwIfAborted();
            input.runAbortSignal.throwIfAborted();
            log.warn(`failed to persist prompt error entry: ${String(entryErr)}`);
          }
        }

        if (input.shouldFlushForContextEngine) {
          sessionManager.flushPendingPersistence();
        }
        return streamSnapshot;
      }),
    );
  } catch (error) {
    const abortedByAttempt = attempt.abortSignal?.aborted && error === attempt.abortSignal.reason;
    const abortedByRun = input.runAbortSignal.aborted && error === input.runAbortSignal.reason;
    if (!abortedByAttempt && !abortedByRun) {
      throw error;
    }
    captured = captureStreamSnapshot();
  }

  return {
    promptError: state.promptError,
    promptErrorSource: state.promptErrorSource,
    timedOutDuringCompaction: input.readLifecycleState().timedOutDuringCompaction,
    ...captured,
    successfulNestedToolNames: [...input.nestedToolActivityState.successfulToolNames],
  };
}

export async function prepareEmbeddedAttemptTransport(input: {
  getAdmittedInputs?: () => readonly UserTranscriptContext[] | undefined;
  assertCronRootCurrent?: () => void;
  attempt: EmbeddedRunAttemptParams;
  session: AgentSession;
  settingsManager: SettingsManager;
  providerThinkingLevel: ProviderThinkLevel | undefined;
  onCurrentTurnImageFailure?: (count: number) => void;
  sessionAgentId: string;
  workspaceDir: string;
  workspaceOnly: boolean;
  agentDir: string;
  abortSignal: AbortSignal;
  getProviderRuntimeHandle: () => ProviderRuntimePluginHandle;
  sandboxSessionKey: string;
  sandbox?: SandboxContext | null;
  codeModeControlsEnabled: boolean;
  preparedRequesterPolicy: NativeWebSearchToolPolicyParams["preparedRequesterPolicy"];
  getDeferredToolEntries?: () => readonly { name: string }[] | undefined;
  providerPromptState: {
    state: ProviderPromptState;
    effectiveContextTokenBudget: number;
    recordEvent?: (type: string, data?: Record<string, unknown>) => void;
  };
}) {
  const attempt = input.attempt;
  const session = input.session;
  const assertAdmittedCurrent = resolveAdmittedRunActiveAssertion(
    attempt.admittedRunContext,
    input.abortSignal,
  );
  const runtime = attempt.preparedModelRuntime;
  const profileId = attempt.authProfileId;
  const credential = profileId ? attempt.authProfileStore?.profiles[profileId] : undefined;
  const selectedCredential =
    runtime &&
    resolveSelectedModelCredential({
      provider: attempt.model.provider,
      profileId,
      mode: credential?.type ?? attempt.runtimePlan?.auth.selectedAuthMode,
    });
  const recordServiceTier =
    runtime?.accountCatalog &&
    selectedCredential &&
    selectedCredential.source !== "harness" &&
    selectedCredential.requirement === "api-key" &&
    attempt.model.provider === "openai" &&
    attempt.model.api === "openai-responses"
      ? runtime.accountCatalog.prepareServiceTierObserver({ selectedCredential, credential })
      : undefined;
  const defaultSessionStreamFn = resolveEmbeddedAgentBaseStreamFn({
    session,
  });
  const resolvedTransport = resolveExplicitSettingsTransport({
    settingsManager: input.settingsManager,
    sessionTransport: session.agent.transport,
  });
  if (
    attempt.cyberAccessProgram !== undefined &&
    attempt.cyberAccessProgram !== "standard" &&
    attempt.provider !== "openai"
  ) {
    throw new Error(
      "Daybreak access is unsupported by this provider. Select Standard or an OpenAI model.",
    );
  }
  const policyModel = await applyAccountModelServiceTiers({
    model: attempt.model,
    runtime,
    profileId,
    credential,
    route: attempt.runtimePlan?.auth.modelRoute,
  });
  const streamExtraParamsOverride = {
    ...attempt.streamParams,
    ...(attempt.sessionForkRequest?.recentHistory ? { cacheRetention: "none" } : {}),
    fastMode: attempt.fastMode,
    ...(attempt.provider === "openai" && attempt.cyberAccessProgram !== undefined
      ? { accessPrograms: { cyber: attempt.cyberAccessProgram } }
      : {}),
  };
  const selectedAuth = attempt.runtimePlan?.auth;
  const auth = selectedAuth?.selectedAuthMode
    ? { mode: selectedAuth.selectedAuthMode, authFlow: selectedAuth.selectedAuthFlow }
    : undefined;
  const extraParamsContext = {
    extraParamsOverride: streamExtraParamsOverride,
    thinkingLevel: input.providerThinkingLevel,
    agentId: input.sessionAgentId,
    workspaceDir: input.workspaceDir,
    model: attempt.model,
    resolvedTransport,
  };
  const resolvedExtraParams =
    attempt.runtimePlan?.transport.resolveExtraParams(extraParamsContext) ??
    resolvePreparedExtraParams({
      ...extraParamsContext,
      cfg: attempt.config,
      transportConfig: attempt.transportConfig,
      provider: attempt.provider,
      modelId: attempt.modelId,
      providerRuntimeHandle: input.getProviderRuntimeHandle(),
      agentDir: input.agentDir,
      auth,
    });
  const ultrafastFallback =
    attempt.fastMode === "ultrafast"
      ? resolveUltrafastFallback({
          config: attempt.config,
          model: policyModel,
          runtimeId: OPENCLAW_AGENT_RUNTIME_ID,
          params: resolvedExtraParams,
          authMode: selectedAuth?.selectedAuthMode,
        })
      : undefined;
  if (ultrafastFallback) {
    streamExtraParamsOverride.fastMode = ultrafastFallback === "fast";
  }
  const effectiveExtraParams = ultrafastFallback
    ? { ...resolvedExtraParams, fastMode: ultrafastFallback === "fast" }
    : resolvedExtraParams;
  const assertAccessCurrent = await prepareEmbeddedAccessProgramGuard(
    attempt,
    effectiveExtraParams,
  );
  const assertRunCurrent = () => {
    assertAdmittedCurrent?.();
    input.assertCronRootCurrent?.();
    assertAccessCurrent?.();
  };
  for (const recorder of turnInputRecorders(
    attempt.replyOperation,
    attempt.userTurnTranscriptRecorder,
  )) {
    const recording = readRecordingDestination(recorder);
    if (!recording || (await recordingMatchesAttempt(recording, attempt, input.sessionAgentId))) {
      continue;
    }
    if (!recording.submitted) {
      const { excludeUnsentRecording } =
        await import("../../../sessions/user-turn-transcript-updates.js");
      await excludeUnsentRecording(recorder, recording.revision, assertRunCurrent);
    }
    const message = recording.submitted
      ? "The recording destination changed. Your clip was not resent. Restore the original selection or record again."
      : "The recording destination changed. Your clip was not sent. Restore the original selection or record again.";
    const error = new AgentHarnessPreflightError(message, { userMessage: message });
    recordModelFallbackStop(error);
    throw error;
  }
  const providerStreamFn = registerProviderStreamForModel({
    model: attempt.model,
    cfg: attempt.transportConfig ?? attempt.config,
    agentDir: input.agentDir,
    workspaceDir: input.workspaceDir,
    auth,
  });
  const transportApiKey = await resolveEmbeddedAgentApiKey({
    provider: attempt.model.provider,
    resolvedApiKey: attempt.resolvedApiKey,
    authStorage: attempt.authStorage,
  });
  const {
    streamFn,
    strategy: streamStrategy,
    resolveOutputTokens: transportOutputTokens,
    wrapApiKey,
  } = selectEmbeddedAgentStream({
    currentStreamFn: defaultSessionStreamFn,
    providerStreamFn,
    providerOutputTokens: input.getProviderRuntimeHandle().plugin?.resolveRequestOutputTokens,
    sessionId: attempt.sessionId,
    promptCacheKey: attempt.promptCacheKey,
    signal: input.abortSignal,
    model: attempt.model,
    resolvedApiKey: attempt.resolvedApiKey,
    transportAuthAvailable: Boolean(transportApiKey?.trim()),
    authProfileId: attempt.runtimePlan?.auth.forwardedAuthProfileId,
    authStorage: attempt.authStorage,
    assertCurrent: assertRunCurrent,
  });
  const admitted = runtime?.capturedModelCatalog?.admitted ?? runtime?.modelCatalog;
  const privateOutcomes =
    profileId &&
    credential &&
    selectedCredential?.source === "profile" &&
    selectedCredential.requirement === "subscription" &&
    acceptsAudioBlocks(attempt.model.api)
      ? runtime?.accountCatalog?.readPublishedOutcomes(profileId, credential)
      : undefined;
  const providerInput = resolveAttemptProviderInput(
    attempt.model,
    attempt.config,
    admitted,
    runtime?.metadataSnapshot?.manifestRegistry,
    profileId,
    privateOutcomes,
  );
  const supportsNativeAudio = providerInput?.includes("audio") ?? false;
  const audio = supportsNativeAudio ? undefined : promptAudioInput(attempt);
  if (audio === "recording") {
    const message = "Choose a model that accepts audio input to send this recording.";
    throw new AgentHarnessPreflightError(message, { userMessage: message });
  }
  const audioUploadTranscripts = audio
    ? await transcribeAudioUploads(audio, {
        userTurnTranscriptRecorder: attempt.userTurnTranscriptRecorder,
        config: attempt.config,
        modelSelectionLocked: attempt.modelSelectionLocked,
        agentId: input.sessionAgentId,
        agentDir: input.agentDir,
        workspaceDir: input.workspaceDir,
        sessionKey: attempt.sessionKey,
        messageProvider: attempt.messageProvider ?? attempt.messageChannel,
        chatType: attempt.chatType,
        provider: attempt.provider,
        modelId: attempt.modelId,
        api: attempt.model.api,
        signal: input.abortSignal,
        assertCurrent: assertRunCurrent,
      })
    : undefined;
  const deliveredNotes = new Set<unknown>();
  const boundaryStreamFn = wrapStreamFnWithMessageTransform(
    streamFn,
    (messages) => {
      const projected = supportsNativeAudio
        ? messages
        : projectAudioUploads(messages, audioUploadTranscripts);
      if (!attempt.sessionForkRequest?.cachedReply) {
        return projected;
      }
      const historyEnd = projected.findLastIndex((message) => message.role === "assistant");
      const fork = projected.slice();
      for (let index = historyEnd + 1; index < fork.length; index++) {
        const message = fork[index];
        if (message?.role === "user") {
          fork[index] = { ...message, cacheCheckpoint: false };
        }
      }
      return fork;
    },
    async ({ context, deferredNames, ...provider }) => {
      assertRunCurrent?.();
      const admittedInputs = supportsNativeAudio ? input.getAdmittedInputs?.() : undefined;
      const pendingInputs =
        attempt.thinkLevel === "persistent"
          ? admittedInputs
          : admittedInputs?.filter(
              (item) => !deliveredNotes.has(item.projectionId ?? item.runtimeMessage),
            );
      const prepared = await materializeProviderContext({
        ...provider,
        context,
        inputTransforms: providerTextTransforms?.input,
        preserveAudioHistory: attempt.thinkLevel === "persistent",
        admittedInputs: pendingInputs,
        catalogRead: input.codeModeControlsEnabled && deferredNames?.has("read") === true,
        sendOggVoiceNotes:
          supportsNativeAudio &&
          mayReceiveOggVoiceNotes({
            cfg: attempt.config,
            baseUrl: attempt.model.baseUrl,
            transportConfig: attempt.transportConfig,
            provider: attempt.provider,
            modelId: attempt.modelId,
            api: attempt.model.api,
          }),
        readAudioOwner:
          attempt.config?.gateway?.controlUi?.experimental?.audioRecordings === true
            ? input.abortSignal
            : undefined,
        supportsNativeAudio,
        supportsNativeVideo: providerInput?.includes("video"),
        imageSessionKey: promptImageSessionKey(attempt),
        workspaceDir: input.workspaceDir,
        agentWorkspaceDir: attempt.workspaceDir,
        workspaceOnly: input.workspaceOnly,
        maxDimensionPx: resolveImageSanitizationLimits(attempt.config).maxDimensionPx,
        localRoots: input.workspaceOnly
          ? undefined
          : sessionMediaLocalRoots({
              cfg: attempt.config,
              agentId: input.sessionAgentId,
              sessionWorkspaceDir: input.workspaceDir,
            }),
        onCurrentTurnImageFailure: input.onCurrentTurnImageFailure,
        sandbox:
          input.sandbox?.enabled && input.sandbox.fsBridge
            ? { root: input.sandbox.workspaceDir, bridge: input.sandbox.fsBridge }
            : undefined,
      });
      assertRunCurrent?.();
      if (attempt.thinkLevel !== "persistent") {
        for (const item of pendingInputs ?? []) {
          deliveredNotes.add(item.projectionId ?? item.runtimeMessage);
        }
      }
      return prepared;
    },
  );
  let deferredToolEntries: readonly { name: string }[] | undefined;
  let deferredToolNames: ReadonlySet<string> | undefined;
  const readDeferredToolNames = () => {
    const entries = input.getDeferredToolEntries?.();
    if (entries !== deferredToolEntries) {
      deferredToolEntries = entries;
      deferredToolNames = entries && new Set(entries.map((entry) => entry.name));
    }
    return deferredToolNames;
  };
  session[agentSessionDeferredToolNames] = readDeferredToolNames;
  session.agent.streamFn = (model, context, options) => {
    const names =
      // SAFETY: Only the optional provider-owned symbol is read; ordinary stream options fall back to the session catalog.
      (options as ProviderStreamOptions | undefined)?.[PROVIDER_DEFERRED_TOOL_NAMES] ??
      readDeferredToolNames();
    const providerOptions = {
      ...options,
      ...(providerInput ? { [PROVIDER_MODEL_INPUT]: providerInput } : {}),
      ...(names ? { [PROVIDER_DEFERRED_TOOL_NAMES]: names } : {}),
      ...(attempt.providerStateScope ? { [PROVIDER_STATE_SCOPE]: attempt.providerStateScope } : {}),
      ...(attempt.sessionForkRequest?.pin?.sessionId
        ? { [PROVIDER_STATE_SOURCE]: attempt.sessionForkRequest.pin.sessionId }
        : {}),
      ...(attempt.sessionForkRequest?.cachePrewarm ? { cachePrewarm: true as const } : {}),
    };
    return withGuardedFetchBeforeRequest(assertAccessCurrent, () =>
      boundaryStreamFn(model, context, providerOptions),
    );
  };
  const sessionFork = attempt.sessionForkRequest;
  let forkSearchAdmitted = false;
  const settledRequest =
    attempt.operation === "settled-tool-finalization" ? readSettledTurnRequest(attempt) : undefined;
  session.agent.streamFn = wrapStreamFnWithProviderPromptState({
    streamFn: session.agent.streamFn,
    ...input.providerPromptState,
    persistent: attempt.thinkLevel === "persistent",
    readBranch: () => session.sessionManager[sessionManagerReadTranscriptBranch](),
    transformPayload: createAttemptModelRequestTransformer(
      attempt,
      input.sessionAgentId,
      input.providerPromptState.state,
    ),
    ...(sessionFork
      ? {
          finalizePayload: (payload: Record<string, unknown>, payloadModel: Model) =>
            applySessionForkRequest(payload, sessionFork, {
              api: payloadModel.api,
              allowedTools: attempt.toolExecutionAllow ?? [],
              nativeWebSearchAllowedByToolPolicy: forkSearchAdmitted,
            }),
        }
      : settledRequest
        ? {
            finalizePayload: (payload: Record<string, unknown>, payloadModel: Model) =>
              applySettledTurnRequest(payload, settledRequest, payloadModel.api),
          }
        : {}),
  });
  session.agent.streamFn = wrapStreamFnWithProviderReviewContinuation({
    streamFn: session.agent.streamFn,
    acknowledgment: attempt.providerReviewAcknowledgment,
    runId: attempt.runId,
    assertCurrent: () => {
      input.abortSignal.throwIfAborted();
      assertRunCurrent?.();
    },
  });
  const providerTextTransforms = resolveProviderTextTransforms({
    provider: attempt.provider,
    config: attempt.config,
    workspaceDir: input.workspaceDir,
    runtimeHandle: input.getProviderRuntimeHandle(),
  });
  if (providerTextTransforms?.input?.length) {
    session.agent.streamFn = wrapStreamFnTextTransforms({
      streamFn: session.agent.streamFn,
      input: providerTextTransforms.input,
      transformSystemPrompt: false,
    });
  }
  const nativeWebSearchPolicyContext = {
    webSearchEnabled:
      attempt.disableTools !== true &&
      attempt.toolOverrides?.webSearch !== false &&
      (!attempt.toolExecutionAllow ||
        attempt.sessionForkRequest !== undefined ||
        isToolExecutionAllowed(attempt.toolExecutionAllow, "web_search")),
    runtimeToolAllowlist:
      attempt.exactToolGrant && !createExactToolMatcher(attempt.exactToolGrant)("web_search")
        ? []
        : toolGrantNames(readToolGrant(attempt)),
    sessionKey: input.sandboxSessionKey,
    sandboxToolPolicy: input.sandbox?.tools,
    messageProvider: attempt.messageProvider ?? attempt.messageChannel,
    agentAccountId: attempt.agentAccountId,
    preparedRequesterPolicy: input.preparedRequesterPolicy,
    groupChannel: attempt.groupChannel,
    groupSpace: attempt.groupSpace,
    spawnedBy: attempt.spawnedBy,
    senderId: attempt.senderId,
    senderName: attempt.senderName,
    senderUsername: attempt.senderUsername,
    senderE164: attempt.senderE164,
  };

  if (recordServiceTier && selectedCredential && selectedCredential.source !== "harness") {
    session.agent.streamFn = createOpenAIServiceTierObservationWrapper(
      session.agent.streamFn,
      (model, observation) =>
        !input.abortSignal.aborted &&
        recordServiceTier({
          modelId: model.id,
          runtimeId: "openclaw",
          api: model.api,
          baseUrl: model.baseUrl,
          ...observation,
        }),
      {
        runId: attempt.runId,
        sessionId: attempt.sessionId,
        authScope: input.agentDir,
        accountRoute: selectedCredential.identityKey,
      },
      policyModel.compat && "supportedServiceTiers" in policyModel.compat
        ? policyModel.compat.supportedServiceTiers
        : undefined,
    );
  }
  const applied = await withPreparedSessionCapabilityRead(() =>
    applyExtraParamsToAgent(
      session.agent,
      attempt.config,
      attempt.provider,
      attempt.modelId,
      streamExtraParamsOverride,
      input.providerThinkingLevel,
      input.sessionAgentId,
      input.workspaceDir,
      policyModel,
      input.agentDir,
      resolvedTransport,
      {
        resolveOutputTokens: transportOutputTokens,
        preparedExtraParams: effectiveExtraParams,
        cachePreference: attempt.runtimePlan?.transport?.resolveCachePreference?.({
          provider: attempt.provider,
          modelId: attempt.modelId,
          model: policyModel,
        }),
        transportConfig: attempt.transportConfig,
        modelCallUrgency: resolveModelCallUrgency(attempt),
        fallbackActive: attempt.fallbackActive,
        auth,
        nativeWebSearchPolicyContext,
      },
    ),
  );
  const { nativeWebSearchAllowedByToolPolicy, resolveOutputTokens } = applied;
  forkSearchAdmitted = nativeWebSearchAllowedByToolPolicy === true;
  if (input.codeModeControlsEnabled) {
    session.agent.streamFn = createCodexNativeWebSearchWrapper(session.agent.streamFn, {
      config: attempt.config,
      agentDir: input.agentDir,
      agentId: input.sessionAgentId,
      ...nativeWebSearchPolicyContext,
      nativeWebSearchAllowedByToolPolicy,
      codeModeToolSurfaceEnabled: true,
    });
  }
  const modelCompat = attempt.model.compat;
  const promptCacheCompat =
    modelCompat && ("supportsPromptCacheKey" in modelCompat || "cacheControlFormat" in modelCompat)
      ? {
          ...("supportsPromptCacheKey" in modelCompat
            ? { supportsPromptCacheKey: modelCompat.supportsPromptCacheKey }
            : {}),
          ...("cacheControlFormat" in modelCompat
            ? { cacheControlFormat: modelCompat.cacheControlFormat }
            : {}),
        }
      : undefined;
  const effectivePromptCacheRetention = resolveCacheRetention(
    effectiveExtraParams,
    attempt.provider,
    attempt.model.api,
    attempt.modelId,
    promptCacheCompat,
    attempt.model.baseUrl,
  );
  const agentTransportOverride = resolveAgentTransportOverride({
    settingsManager: input.settingsManager,
    effectiveExtraParams,
  });
  const effectiveAgentTransport = agentTransportOverride ?? session.agent.transport;
  session.agent.transport = effectiveAgentTransport;
  const contextPruning = attempt.config?.agents?.defaults?.contextPruning;
  const skipsClientPruning =
    contextPruning?.mode === "cache-ttl" &&
    isAnthropicServerToolClearingEnabled(attempt.model, transportApiKey);
  if (skipsClientPruning && contextPruning.anthropicToolClearing) {
    const baseStreamFn = session.agent.streamFn;
    session.agent.streamFn = (model, context, options) => {
      const requestOptions = { ...options, cacheTtlPruning: { tools: contextPruning.tools } };
      return baseStreamFn(model, context, requestOptions);
    };
  }
  // Wrappers must distinguish a default effort from the same level selected
  // explicitly before turning the level into provider-specific request fields.
  const configuredStream = session.agent.streamFn;
  session.agent.streamFn = wrapApiKey((model, context, options) => {
    const providerOptions = { ...options, openclawThinkingExplicit: attempt.thinkingExplicit };
    return configuredStream(model, context, providerOptions);
  });
  return {
    supportsNativeAudio,
    skipsClientPruning,
    effectiveAgentTransport,
    effectiveExtraParams,
    effectivePromptCacheRetention,
    providerTextTransforms,
    streamStrategy,
    ...(resolveOutputTokens ? { resolveOutputTokens } : {}),
    ultrafastFallback,
  };
}
