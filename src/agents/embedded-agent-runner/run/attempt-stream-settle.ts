import {
  PROVIDER_DEFERRED_TOOL_NAMES,
  PROVIDER_MODEL_INPUT,
  PROVIDER_STATE_SCOPE,
  PROVIDER_STATE_SOURCE,
} from "@openclaw/ai/provider-types";
import { isAnthropicServerToolClearingEnabled } from "@openclaw/ai/transports";
import { supportsPersistentReasoning } from "@openclaw/model-catalog-core/model-catalog-types";
import type { ModelCompatConfig } from "../../../config/zod-schema.model-compat.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { withGuardedFetchBeforeRequest } from "../../../infra/net/fetch-request-authority.js";
import { createOpenAIServiceTierObservationWrapper } from "../../../llm/providers/stream-wrappers/openai-service-tier-observation.js";
import { createCodexNativeWebSearchWrapper } from "../../../llm/providers/stream-wrappers/openai.js";
import { sessionMediaLocalRoots } from "../../../media/session-media-local-roots.js";
import type { ProviderRuntimePluginHandle } from "../../../plugins/provider-hook-runtime.js";
import { resolveProviderTextTransforms } from "../../../plugins/provider-runtime.js";
import { resolveAdmittedRunActiveAssertion } from "../../admitted-run-context.js";
import type { AgentRunAttemptFailureSource } from "../../agent-run-terminal-outcome.js";
import type { NativeWebSearchToolPolicyParams } from "../../codex-native-web-search-core.js";
import type { subscribeEmbeddedAgentSession } from "../../embedded-agent-subscribe.js";
import { resolveImageSanitizationLimits } from "../../image-sanitization.js";
import { resolveSelectedModelCredential } from "../../model-auth-selected-credential.js";
import { applyAccountModelServiceTiers } from "../../model-catalog-service-tiers.js";
import { configuredModelSupportsNativeVideo } from "../../model-input.js";
import { wrapStreamFnTextTransforms } from "../../plugin-text-transforms.js";
import { registerProviderStreamForModel } from "../../provider-stream.js";
import { resolveModelCallUrgency } from "../../run-trigger.js";
import type { SandboxContext } from "../../sandbox/types.js";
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
  getPersistentReasoningState,
  type ProviderPromptState,
  readCompactedToolHistory,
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
  getRunAbortDeadlineAtMs: () => number | undefined;
  onRunAbortDeadlineChanged: (listener: () => void) => () => void;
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

  // Snapshot only outside compaction. Compaction rewrites history in place and
  // cannot be allowed to leave the timeout result with a half-written view.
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
      // The flush rides the same delivery chain the finalize-phase join just
      // bounded; a wedged lane (including the supported blockReplyTimeoutMs: 0
      // path) must not park settlement until the 48h run budget either.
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
    // Keep cache timing bound to the assistant that supplied the exact usage.
    // A terminal zero-usage abort must not advance TTL for the previous call.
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
            // Worker errors lose object identity; use the live owner's cancellation reason.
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
    // Cancellation fences writes, but after-turn still needs the settled messages and usage.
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
  /** Hidden catalog entries that a direct call hydrates in this run. */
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
  // Observation initializes the account entry; capture Access authority only after it exists.
  const recordServiceTier =
    runtime?.accountCatalog &&
    selectedCredential &&
    selectedCredential.source !== "harness" &&
    selectedCredential.requirement === "api-key" &&
    attempt.model.provider === "openai" &&
    attempt.model.api === "openai-responses"
      ? runtime.accountCatalog.prepareServiceTierObserver({ selectedCredential, credential })
      : undefined;
  // Rebuild each turn from the session's original stream base so prior-turn
  // wrappers do not pin us to stale provider/API transport behavior.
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
  const streamExtraParamsOverride = {
    ...attempt.streamParams,
    fastMode: attempt.fastMode,
    ...(attempt.provider === "openai" && attempt.cyberAccessProgram !== undefined
      ? { accessPrograms: { cyber: attempt.cyberAccessProgram } }
      : {}),
  };
  const selectedAuth = attempt.runtimePlan?.auth;
  const auth = selectedAuth?.selectedAuthMode
    ? { mode: selectedAuth.selectedAuthMode, authFlow: selectedAuth.selectedAuthFlow }
    : undefined;
  const persistentReasoning =
    attempt.thinkLevel === "persistent"
      ? getPersistentReasoningState(input.providerPromptState.state, attempt)
      : undefined;
  if (
    persistentReasoning &&
    (selectedCredential?.source === "harness" ||
      selectedCredential?.requirement !== "api-key" ||
      !supportsPersistentReasoning(attempt.model))
  ) {
    throw new Error(
      "Persistent requires an OpenAI Responses API key. Select another thinking level or account.",
    );
  }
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
  const effectiveExtraParams = resolvedExtraParams;
  const assertAccessCurrent = await prepareEmbeddedAccessProgramGuard(
    attempt,
    effectiveExtraParams,
  );
  const assertRunCurrent = () => {
    assertAdmittedCurrent?.();
    input.assertCronRootCurrent?.();
    assertAccessCurrent?.();
  };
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
    wrapApiKey,
  } = selectEmbeddedAgentStream({
    currentStreamFn: defaultSessionStreamFn,
    providerStreamFn,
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
  const boundaryStreamFn = wrapStreamFnWithMessageTransform(
    streamFn,
    // A cached reply is sent once: its prompt items after the history take no cache checkpoint.
    attempt.sessionForkRequest?.cachedReply
      ? (messages) => {
          const historyEnd = messages.findLastIndex((message) => message.role === "assistant");
          return messages.map((message, index) =>
            index > historyEnd && message.role === "user"
              ? { ...message, cacheCheckpoint: false as const }
              : message,
          );
        }
      : (messages) => messages,
    async ({ context, ...provider }) => {
      assertRunCurrent?.();
      const prepared = await materializeProviderContext({
        ...provider,
        context,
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
      return prepared;
    },
  );
  const providerInput = configuredModelSupportsNativeVideo({
    cfg: attempt.config,
    provider: attempt.model.provider,
    modelId: attempt.model.id,
    api: attempt.model.api,
  })
    ? [...attempt.model.input, "video" as const]
    : undefined;
  let deferredToolEntries: readonly { name: string }[] | undefined;
  let deferredToolNames: ReadonlySet<string> | undefined;
  // A direct provider transport replaces the session SDK stream, so attach
  // turn-owned thinking provenance to the selected transport as well.
  session.agent.streamFn = (model, context, options) => {
    const entries = input.getDeferredToolEntries?.();
    if (entries !== deferredToolEntries) {
      deferredToolEntries = entries;
      deferredToolNames = entries && new Set(entries.map((entry) => entry.name));
    }
    const persistentSummary = persistentReasoning && session.isCompacting;
    const providerOptions = {
      ...options,
      openclawThinkingExplicit: attempt.thinkingExplicit,
      ...(persistentReasoning && !persistentSummary
        ? {
            persistentReasoning,
            readCompactedToolHistory: (responseId: string) =>
              readCompactedToolHistory(
                session.sessionManager[sessionManagerReadTranscriptBranch](),
                responseId,
              ),
            transport: "sse" as const,
          }
        : {}),
      ...(providerInput ? { [PROVIDER_MODEL_INPUT]: providerInput } : {}),
      ...(deferredToolNames ? { [PROVIDER_DEFERRED_TOOL_NAMES]: deferredToolNames } : {}),
      ...(!persistentSummary && attempt.providerStateScope
        ? { [PROVIDER_STATE_SCOPE]: attempt.providerStateScope }
        : {}),
      // A fork continues from its source's last response, so it reads the source's own prefix.
      ...(!persistentSummary && attempt.sessionForkRequest?.pin?.sessionId
        ? { [PROVIDER_STATE_SOURCE]: attempt.sessionForkRequest.pin.sessionId }
        : {}),
      ...(attempt.sessionForkRequest?.cachePrewarm ? { cachePrewarm: true as const } : {}),
    };
    // Async payload preparation outlives stream admission; managed fetch rechecks Access at egress.
    return withGuardedFetchBeforeRequest(assertAccessCurrent, () =>
      boundaryStreamFn(model, context, providerOptions),
    );
  };
  // Install inside provider/config wrappers so their full onPayload chain runs
  // before admission hashes the request body that the built-in transport sends.
  const sessionFork = attempt.sessionForkRequest;
  const settledRequest =
    attempt.operation === "settled-tool-finalization" ? readSettledTurnRequest(attempt) : undefined;
  session.agent.streamFn = wrapStreamFnWithProviderPromptState({
    streamFn: session.agent.streamFn,
    ...input.providerPromptState,
    transformPayload: createAttemptModelRequestTransformer(attempt, input.sessionAgentId),
    ...(sessionFork
      ? {
          finalizePayload: (payload: Record<string, unknown>) =>
            applySessionForkRequest(payload, sessionFork, {
              api: attempt.model.api,
              allowedTools: attempt.toolExecutionAllow ?? [],
            }),
        }
      : settledRequest
        ? {
            finalizePayload: (payload: Record<string, unknown>) =>
              applySettledTurnRequest(payload, settledRequest, attempt.model.api),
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
    // Hosted search executes before client-side gates, so it honors the execution cap. A session
    // fork lists it like its session, so the fork shares the session's cached tools prefix.
    webSearchEnabled:
      attempt.disableTools !== true &&
      attempt.toolOverrides?.webSearch !== false &&
      (!attempt.toolExecutionAllow ||
        attempt.sessionForkRequest !== undefined ||
        isToolExecutionAllowed(attempt.toolExecutionAllow, "web_search")),
    runtimeToolAllowlist: attempt.toolsAllow,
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

  const policyModel = await applyAccountModelServiceTiers({
    model: attempt.model,
    runtime,
    profileId,
    credential,
    route: attempt.runtimePlan?.auth.modelRoute,
  });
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
  const { nativeWebSearchAllowedByToolPolicy } = await withPreparedSessionCapabilityRead(() =>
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
        preparedExtraParams: effectiveExtraParams,
        transportConfig: attempt.transportConfig,
        modelCallUrgency: resolveModelCallUrgency(attempt),
        fallbackActive: attempt.fallbackActive,
        auth,
        nativeWebSearchPolicyContext,
      },
    ),
  );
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
  const effectivePromptCacheRetention = resolveCacheRetention(
    effectiveExtraParams,
    attempt.provider,
    attempt.model.api,
    attempt.modelId,
  );
  const agentTransportOverride = resolveAgentTransportOverride({
    settingsManager: input.settingsManager,
    effectiveExtraParams,
  });
  const effectiveAgentTransport = agentTransportOverride ?? session.agent.transport;
  session.agent.transport = effectiveAgentTransport;
  const contextPruning = attempt.config?.agents?.defaults?.contextPruning;
  const serverToolClearingEnabled =
    contextPruning?.mode === "cache-ttl" &&
    isAnthropicServerToolClearingEnabled(attempt.model, transportApiKey);
  if (serverToolClearingEnabled) {
    // One owner: the decision that suspends client-side pruning also hands the
    // clearing request to the transport, so neither can happen without the other.
    const baseStreamFn = session.agent.streamFn;
    session.agent.streamFn = (model, context, options) => {
      const requestOptions = { ...options, cacheTtlPruning: { tools: contextPruning?.tools } };
      return baseStreamFn(model, context, requestOptions);
    };
  }
  // Agent turns carry no credential, and provider wrappers classify auth from
  // options.apiKey (for example Anthropic OAuth identity), so attach it outermost.
  session.agent.streamFn = wrapApiKey(session.agent.streamFn);
  return {
    serverToolClearingEnabled,
    effectiveAgentTransport,
    effectiveExtraParams,
    effectivePromptCacheRetention,
    providerTextTransforms,
    streamStrategy,
  };
}
