import path from "node:path";
import { providerToolResultObserver } from "@openclaw/ai/internal/shared";
import { isPathRelativeEscape } from "@openclaw/fs-safe/path";
import { getRuntimeConfigSnapshot } from "../../../config/config.js";
import type { ModelCompatConfig } from "../../../config/zod-schema.model-compat.js";
import { OPENCLAW_EMBEDDED_CONTEXT_ENGINE_HOST } from "../../../context-engine/host-compat.js";
import { buildContextEngineRuntimeSettings } from "../../../context-engine/runtime-settings.js";
import type { ContextEngine } from "../../../context-engine/types.js";
import { truncateDiagnosticContent } from "../../../infra/diagnostic-content.js";
import {
  diagnosticErrorCategory,
  diagnosticErrorMessage,
} from "../../../infra/diagnostic-error-metadata.js";
import {
  emitTrustedDiagnosticEvent,
  emitTrustedDiagnosticEventWithPrivateData,
} from "../../../infra/diagnostic-events.js";
import { resolveDiagnosticModelContentCapturePolicy } from "../../../infra/diagnostic-llm-content.js";
import {
  createChildDiagnosticTraceContext,
  createDiagnosticTraceContext,
  freezeDiagnosticTraceContext,
  getActiveDiagnosticTraceContext,
} from "../../../infra/diagnostic-trace-context.js";
import { observeDiagnosticsTimelinePhases } from "../../../infra/diagnostics-timeline.js";
import {
  DEFAULT_UNDICI_STREAM_TIMEOUT_MS,
  ensureGlobalUndiciDispatcherStreamTimeouts,
  ensureGlobalUndiciEnvProxyDispatcher,
} from "../../../infra/net/undici-global-dispatcher.js";
import { sessionMediaLocalRoots } from "../../../media/session-media-local-roots.js";
import type { PluginMetadataSnapshot } from "../../../plugins/plugin-metadata-snapshot.types.js";
import {
  resolveProviderRuntimePluginHandle,
  type ProviderRuntimePluginHandle,
} from "../../../plugins/provider-hook-runtime.js";
import { hasPersistedMedia } from "../../../sessions/user-turn-media.js";
import { getUserTurnTranscriptAdmissionOwner } from "../../../sessions/user-turn-transcript-admission.js";
import { readModelPromptProjection } from "../../../sessions/user-turn-transcript.message.js";
import { extractTextFromChatContent } from "../../../shared/chat-content.js";
import { createStageTimingTracker } from "../../../shared/stage-timing.js";
import { resolveAdmittedRunActiveAssertion } from "../../admitted-run-context.js";
import { isEngineCompactionDeclined } from "../../context-pressure.js";
import { DEFAULT_CONTEXT_TOKENS } from "../../defaults.js";
import type { EmbeddedContextFile } from "../../embedded-agent-helpers/context-file.js";
import { resolveImageSanitizationLimits } from "../../image-sanitization.js";
import { isSandboxProvisioningError } from "../../sandbox/provisioning-error.js";
import type { SandboxContext } from "../../sandbox/types.js";
import type { guardSessionManager } from "../../session-tool-result-guard-wrapper.js";
import { sanitizeToolUseResultPairingForModel } from "../../session-transcript-repair.js";
import type { AgentSession } from "../../sessions/index.js";
import { convertToLlm } from "../../sessions/messages.js";
import { setSessionToolResultSpill } from "../../sessions/session-tool-result-preparation.js";
import type { SpillOwner } from "../../sessions/tools/private-temp-file.js";
import { invalidateComputerFrameIfMissing } from "../../tools/computer-tool-shared.js";
import { createWithheldPreToolTracker } from "../../withheld-pre-tool-text.js";
import { resolveAttemptWorkspaceSandbox } from "../../workspace-sandbox.js";
import { isCacheTtlEligibleProvider, readLastCacheTtlTimestamp } from "../cache-ttl.js";
import { log } from "../logger.js";
import { declarePromptHistoryRewrite } from "../prompt-cache-observability.js";
import type { ToolResultPromptProjectionState } from "../session-prompt-state.js";
import {
  installContextEngineLoopHook,
  installToolResultContextGuard,
} from "../tool-result-context-guard.js";
import {
  pruneExpiredCacheTtlToolResults,
  resolveCacheTtlPruningSettings,
} from "../tool-result-truncation.js";
import { mapThinkingLevel, mapThinkingLevelForProvider } from "../utils.js";
import { publishEmbeddedRequestContext } from "./attempt-context-accounting.js";
import { buildLoopPromptCacheInfo } from "./attempt-context-engine-helpers.js";
import { resolveModelPromptText } from "./attempt-llm-boundary.js";
import { buildAfterTurnRuntimeContext } from "./attempt-prompt-helpers.js";
import {
  createEmbeddedRunStageSummaryEmitter,
  logEmbeddedRunStageSummary,
} from "./attempt-stage-timing.js";
import { hydratePromptMediaMessages } from "./images.js";
import type { EmbeddedRunAttemptInternalParams } from "./internal-params.js";
import {
  estimateProjectedRequestTokenPressure,
  resolvePersistedRequestAnchor,
} from "./preemptive-compaction.js";
import { promptImageSessionKey } from "./prompt-image-decisions.js";
import type { EmbeddedRunAttemptParams, EmbeddedRunAttemptResult } from "./types.js";

type PreparedProviderRuntimePluginHandle = ProviderRuntimePluginHandle & {
  modelId: string;
  prepared: true;
};

export type EmbeddedAttemptSetup = Awaited<ReturnType<typeof prepareEmbeddedAttemptSetup>>;

export async function prepareEmbeddedAttemptSetup(params: EmbeddedRunAttemptParams) {
  using phases = observeDiagnosticsTimelinePhases("attempt.setup.initialize");
  // Ultra is a logical orchestration mode, not a provider effort. Preserve it for
  // prompt/status surfaces, then lower only at agent-core and provider boundaries.
  const providerThinkingLevel = mapThinkingLevelForProvider(params.thinkLevel, params.model);
  const agentCoreThinkingLevel = mapThinkingLevel(providerThinkingLevel);
  const proactiveSubagentOrchestration = params.thinkLevel === "ultra";
  // Proxy bootstrap must happen before timeout tuning so the timeouts wrap the
  // active EnvHttpProxyAgent instead of being replaced by a bare proxy dispatcher.
  ensureGlobalUndiciEnvProxyDispatcher();
  ensureGlobalUndiciDispatcherStreamTimeouts({
    timeoutMs: Math.max(params.timeoutMs, DEFAULT_UNDICI_STREAM_TIMEOUT_MS),
  });

  const prepStages = createStageTimingTracker(Date.now);
  const emitPrepStageSummary = createEmbeddedRunStageSummaryEmitter({
    label: "prep stages",
    log,
    runId: params.runId,
    sessionId: params.sessionId,
    tracker: prepStages,
  });
  const emitCorePluginToolStageSummary = (
    phase: string,
    summary: ReturnType<typeof prepStages.snapshot>,
  ) => {
    if (summary.stages.length === 0) {
      return;
    }
    logEmbeddedRunStageSummary(
      summary,
      log,
      () =>
        `[trace:embedded-run] core-plugin-tool stages: runId=${params.runId} sessionId=${params.sessionId} phase=${phase}`,
      { totalThresholdMs: 5_000, stageThresholdMs: 2_000 },
    );
  };

  phases.mark("attempt.setup.workspace");
  const workspace = await resolveAttemptWorkspaceSandbox(params).catch(async (error: unknown) => {
    const recorder = params.userTurnTranscriptRecorder;
    if (isSandboxProvisioningError(error) && recorder?.captureModelPromptProjection) {
      const assertCurrent = resolveAdmittedRunActiveAssertion(
        params.admittedRunContext,
        params.abortSignal,
      );
      if (assertCurrent && !recorder.isBlocked()) {
        try {
          assertCurrent();
          const message = await recorder.resolveMessage();
          assertCurrent();
          if (
            message &&
            hasPersistedMedia(message) &&
            readModelPromptProjection(message) === undefined
          ) {
            // Provisioning is terminal before prompt hooks or provider dispatch. Retain
            // this input's prepared attachment context while its original owner is live.
            await recorder.persistFallback();
            assertCurrent();
            const persisted = recorder.getPersistedMessage?.();
            if (persisted && readModelPromptProjection(persisted) === undefined) {
              const approvedText =
                extractTextFromChatContent(persisted.content, {
                  joinWith: "\n",
                  normalizeText: (value) => value,
                }) ?? "";
              const submittedText = getUserTurnTranscriptAdmissionOwner(recorder)?.submittedText;
              const text =
                submittedText === undefined
                  ? approvedText
                  : resolveModelPromptText({
                      text: approvedText,
                      transcriptPrompt: submittedText,
                      modelPrompt: params.prompt,
                    });
              await recorder.captureModelPromptProjection(text, assertCurrent);
            }
          }
        } catch (retentionError) {
          // Keep the provisioning cause so model fallback cannot retry this setup error.
          throw new AggregateError(
            [error, retentionError],
            "Sandbox setup failed and accepted attachment context could not be retained",
            { cause: retentionError },
          );
        }
      }
    }
    throw error;
  });
  phases.mark("attempt.setup.finalize");
  const { effectiveWorkspace } = workspace;

  const getCurrentAttemptPluginMetadataSnapshot = (): PluginMetadataSnapshot | undefined =>
    params.preparedModelRuntime?.metadataSnapshot;
  let providerRuntimeHandle = params.runtimePlan?.providerRuntimeHandle as
    | PreparedProviderRuntimePluginHandle
    | undefined;
  const getProviderRuntimeHandle = (): PreparedProviderRuntimePluginHandle => {
    if (
      providerRuntimeHandle &&
      providerRuntimeHandle.prepared &&
      providerRuntimeHandle.provider === params.provider &&
      providerRuntimeHandle.modelId === params.modelId &&
      providerRuntimeHandle.workspaceDir === effectiveWorkspace
    ) {
      return providerRuntimeHandle;
    }
    const pluginMetadataSnapshot = getCurrentAttemptPluginMetadataSnapshot();
    providerRuntimeHandle = {
      ...resolveProviderRuntimePluginHandle({
        provider: params.provider,
        modelId: params.modelId,
        config: params.config,
        workspaceDir: effectiveWorkspace,
        env: process.env,
        ...(pluginMetadataSnapshot ? { pluginMetadataSnapshot } : {}),
      }),
      provider: params.provider,
      modelId: params.modelId,
      prepared: true,
      workspaceDir: effectiveWorkspace,
    };
    return providerRuntimeHandle;
  };
  prepStages.mark("workspace-sandbox");

  return {
    agentCoreThinkingLevel,
    ...workspace,
    emitCorePluginToolStageSummary,
    emitPrepStageSummary,
    getCurrentAttemptPluginMetadataSnapshot,
    getProviderRuntimeHandle,
    prepStages,
    proactiveSubagentOrchestration,
    providerThinkingLevel,
  };
}

type PromptCacheRetention = Parameters<typeof buildLoopPromptCacheInfo>[0]["retention"];

// Stream completion can retain this callback beyond the attempt's context guards.
function createCacheTouchRecorder(initialTimestamp: number | null) {
  let lastCacheTouchAt = initialTimestamp;
  return {
    get lastCacheTouchAt() {
      return lastCacheTouchAt;
    },
    recordCacheTouch: (startedAt: number) => {
      lastCacheTouchAt = startedAt;
    },
  };
}

export function installEmbeddedAttemptContextGuards(input: {
  activeContextEngine?: ContextEngine;
  activeSession: AgentSession;
  agentDir: string;
  attempt: EmbeddedRunAttemptInternalParams;
  computerContextEpoch: { value: number };
  spillOwner?: SpillOwner;
  dropThinkingBlocksForEstimate: boolean;
  effectiveCwd: string;
  effectiveFsWorkspaceOnly: boolean;
  effectiveWorkspace: string;
  getPrePromptMessageCount: () => number;
  getPromptCache: () => EmbeddedRunAttemptResult["promptCache"];
  getPromptCacheRetention: () => PromptCacheRetention;
  getServerToolClearingEnabled: () => boolean;
  toolResultPromptProjectionState: ToolResultPromptProjectionState;
  getSystemPrompt: () => string;
  onCurrentTurnImageFailure?: (count: number) => void;
  isOpenAIResponsesApi: boolean;
  repairToolUseResultPairing: boolean;
  sessionAgentId: string;
  sessionManager: ReturnType<typeof guardSessionManager>;
  settingsManager: AgentSession["settingsManager"];
  sandbox?: SandboxContext | null;
}) {
  const { activeContextEngine, activeSession, attempt, settingsManager } = input;
  const contextTokenBudget = Math.max(
    1,
    Math.floor(
      attempt.contextTokenBudget ??
        attempt.model.contextWindow ??
        attempt.model.maxTokens ??
        DEFAULT_CONTEXT_TOKENS,
    ),
  );
  let afterTurnCheckpoint: number | null = null;
  // Set by the latest tool-loop assembly; the request boundary acts on it at a settled tool batch.
  let engineRequestedCompaction = false;

  const cacheTtlCompat: ModelCompatConfig | undefined = attempt.model.compat;
  const contextPruning = attempt.config?.agents?.defaults?.contextPruning;
  // Disabled pruning must not resolve provider hooks and cold-load plugin metadata.
  const cacheTtlSettings =
    contextPruning?.mode === "cache-ttl" &&
    isCacheTtlEligibleProvider(attempt.provider, attempt.modelId, attempt.model.api, {
      baseUrl: attempt.model.baseUrl,
      supportsPromptCacheKey: cacheTtlCompat?.supportsPromptCacheKey,
    })
      ? resolveCacheTtlPruningSettings(contextPruning)
      : undefined;
  const previousCacheTtlTransform = activeSession.agent.transformContext;
  const cacheTouch = createCacheTouchRecorder(
    cacheTtlSettings
      ? readLastCacheTtlTimestamp(
          input.sessionManager,
          { provider: attempt.provider, modelId: attempt.modelId },
          attempt.promptCacheKeepWarm,
        )
      : null,
  );
  if (cacheTtlSettings) {
    activeSession.agent.transformContext = async (messages, signal) => {
      const sourceMessages = previousCacheTtlTransform
        ? await previousCacheTtlTransform.call(activeSession.agent, messages, signal)
        : messages;
      return pruneExpiredCacheTtlToolResults({
        messages: sourceMessages,
        settings: cacheTtlSettings,
        contextWindowTokens: contextTokenBudget,
        lastCacheTouchAt: cacheTouch.lastCacheTouchAt,
        dropThinkingBlocksForEstimate: input.dropThinkingBlocksForEstimate,
        now: Date.now(),
        projectionState: input.toolResultPromptProjectionState,
        // Server-side clearing owns new rounds; earlier client projections still
        // replay so the prefix already sent for this session does not change.
        pruneNewRounds: !input.getServerToolClearingEnabled(),
        onPruned: () => {
          declarePromptHistoryRewrite({ ...attempt, reason: "pruning" });
          cacheTouch.recordCacheTouch(Date.now());
        },
      });
    };
  }

  let removeContextEngineLoopHook: (() => void) | undefined;
  if (activeContextEngine?.info.ownsCompaction === true) {
    const selectedContextEngineId = activeContextEngine.info.id;
    const runtimeSettings = buildContextEngineRuntimeSettings({
      contextEngineHost: OPENCLAW_EMBEDDED_CONTEXT_ENGINE_HOST,
      provider: attempt.provider,
      requestedModel: attempt.requestedModelId,
      resolvedModel: attempt.modelId,
      selectedContextEngineId,
      contextEngineSelectionSource: selectedContextEngineId === "legacy" ? "default" : "configured",
      promptTokenBudget: attempt.contextTokenBudget,
      fallbackReason: attempt.fallbackReason,
      degradedReason: attempt.degradedReason,
    });
    removeContextEngineLoopHook = installContextEngineLoopHook({
      agent: activeSession.agent,
      contextEngine: activeContextEngine,
      sessionId: attempt.sessionId,
      sessionKey: attempt.sessionKey,
      sessionTarget: attempt.sessionTarget,
      sessionFile: attempt.sessionFile,
      tokenBudget: attempt.contextTokenBudget,
      getSystemPrompt: input.getSystemPrompt,
      getTools: () => activeSession.agent.state.tools,
      modelId: attempt.modelId,
      ...(input.repairToolUseResultPairing
        ? {
            repairAssembledMessages: (messages) =>
              sanitizeToolUseResultPairingForModel(messages, input.isOpenAIResponsesApi),
          }
        : {}),
      getPrePromptMessageCount: input.getPrePromptMessageCount,
      retryAdmission: attempt.resumeAfterEngineCompaction
        ? attempt.userTurnTranscriptRecorder?.getAdmissionReceipt()
        : undefined,
      getCurrentUserIdempotencyKey: () =>
        (
          attempt.userTurnTranscriptRecorder?.getPersistedMessage?.() ??
          attempt.userTurnTranscriptRecorder?.message
        )?.idempotencyKey,
      memoryPrompt: {
        agentId: input.sessionAgentId,
        citationsMode: attempt.config?.memory?.citations,
        sandboxed: input.sandbox?.enabled === true,
        projectKey: attempt.preparedModelRuntime?.projectKey ?? undefined,
      },
      // Only the outer accepted-turn owner may advance an admitted engine.
      deferredTurn: attempt.onContextEngineTurnCandidate
        ? {
            prompt: attempt.prompt,
            get availableTools() {
              return new Set(activeSession.agent.state.tools.map((tool) => tool.name));
            },
          }
        : undefined,
      onAfterTurnCheckpoint: (messageCount) => {
        afterTurnCheckpoint = messageCount;
      },
      getRuntimeContext: ({ messages, prePromptMessageCount }) =>
        buildAfterTurnRuntimeContext({
          attempt,
          workspaceDir: input.effectiveWorkspace,
          cwd: input.effectiveCwd,
          agentDir: input.agentDir,
          activeAgentId: input.sessionAgentId,
          tokenBudget: attempt.contextTokenBudget,
          promptCache:
            input.getPromptCache() ??
            buildLoopPromptCacheInfo({
              messagesSnapshot: messages,
              prePromptMessageCount,
              retention: input.getPromptCacheRetention(),
              fallbackLastCacheTouchAt: readLastCacheTtlTimestamp(
                input.sessionManager,
                { provider: attempt.provider, modelId: attempt.modelId },
                attempt.promptCacheKeepWarm,
              ),
            }),
        }),
      getAssemblyBudget: (transcript) => {
        // The newest measured response of this model anchors the price of the next request.
        const anchor = resolvePersistedRequestAnchor(transcript, attempt.model);
        const pressure = estimateProjectedRequestTokenPressure({
          context: {
            systemPrompt: input.getSystemPrompt(),
            tools: activeSession.agent.state.tools,
            messages: convertToLlm(transcript),
          },
          previousRequest: anchor,
          model: attempt.model,
        });
        return {
          contextWindowTokens: contextTokenBudget,
          reserveTokens: settingsManager.getCompactionReserveTokens(),
          promptTokens: pressure.estimatedPromptTokens,
          source: anchor ? "provider_context_usage" : "transcript_estimate",
          ...(anchor ? { measuredTokens: anchor.contextTokens } : {}),
          compactionDeclined: isEngineCompactionDeclined(attempt.runId),
        };
      },
      onCompactionRequest: (requested) => {
        engineRequestedCompaction = requested;
      },
      onActiveTurnRewrite: () => declarePromptHistoryRewrite({ ...attempt, reason: "pruning" }),
      runtimeSettings,
    });
  }
  const removeToolResultGuard = installToolResultContextGuard({
    agent: activeSession.agent,
    contextWindowTokens: contextTokenBudget,
  });

  // Full outputs of results the session bounds go where this run's reader can open them.
  const spill =
    input.sandbox?.enabled && input.sandbox.fsBridge
      ? { sandbox: { root: input.sandbox.workspaceDir, bridge: input.sandbox.fsBridge } }
      : { owner: input.spillOwner };
  setSessionToolResultSpill(input.sessionManager, spill);
  const previousProviderToolResult = providerToolResultObserver.get(activeSession.agent);
  providerToolResultObserver.set(activeSession.agent, (result) =>
    attempt.onToolOutcome?.({ ...result, toolCallOrdinal: attempt.allocateToolOutcomeOrdinal?.() }),
  );

  const withheldPreToolTracker = createWithheldPreToolTracker();
  const previousContextTransform = activeSession.agent.transformContext;
  activeSession.agent.transformContext = async (messages, signal) => {
    const hydrated = await hydratePromptMediaMessages(messages, {
      workspaceDir: input.effectiveWorkspace,
      agentWorkspaceDir: attempt.workspaceDir,
      model: attempt.model,
      maxDimensionPx: resolveImageSanitizationLimits(attempt.config).maxDimensionPx,
      workspaceOnly: input.effectiveFsWorkspaceOnly,
      localRoots: input.effectiveFsWorkspaceOnly
        ? undefined
        : sessionMediaLocalRoots({
            cfg: attempt.config,
            agentId: input.sessionAgentId,
            sessionWorkspaceDir: input.effectiveWorkspace,
          }),
      sandbox:
        input.sandbox?.enabled && input.sandbox.fsBridge
          ? { root: input.sandbox.workspaceDir, bridge: input.sandbox.fsBridge }
          : undefined,
      onCurrentTurnImageFailure: input.onCurrentTurnImageFailure,
      imageSessionKey: promptImageSessionKey(attempt),
    });
    const modelContext = previousContextTransform
      ? await previousContextTransform.call(activeSession.agent, hydrated, signal)
      : hydrated;
    invalidateComputerFrameIfMissing({
      contextEpoch: input.computerContextEpoch,
      messages: modelContext,
      imagesBlocked: settingsManager.getBlockImages(),
    });
    return withheldPreToolTracker.annotateOutgoingMessages(modelContext, signal);
  };

  return {
    /** Whether the latest tool-loop assembly asked for a compaction. */
    engineRequestedCompaction: () => engineRequestedCompaction,
    /** Prices the projected request for context accounting; compaction belongs to the request boundary. */
    observeRequestPressure: async (
      request: Pick<
        Parameters<typeof estimateProjectedRequestTokenPressure>[0],
        "context" | "previousRequest" | "fixedTokenPressure"
      >,
    ) => {
      const { estimatedPromptTokens } = estimateProjectedRequestTokenPressure({
        ...request,
        model: attempt.model,
      });
      await publishEmbeddedRequestContext(attempt, estimatedPromptTokens);
      return estimatedPromptTokens;
    },
    getAfterTurnCheckpoint: () => afterTurnCheckpoint,
    recordCacheTouch: cacheTouch.recordCacheTouch,
    withheldPreToolTracker,
    remove: () => {
      withheldPreToolTracker.clear();
      activeSession.agent.transformContext = previousContextTransform;
      providerToolResultObserver.set(activeSession.agent, previousProviderToolResult);
      removeToolResultGuard();
      removeContextEngineLoopHook?.();
      activeSession.agent.transformContext = previousCacheTtlTransform;
    },
  };
}

export type EmitDiagnosticRunCompleted = (
  outcome: "completed" | "aborted" | "blocked" | "error",
  err?: unknown,
  extra?: { blockedBy?: string; finalResponse?: string },
) => void;

export function startEmbeddedAttemptDiagnostics(params: EmbeddedRunAttemptParams) {
  const diagnosticTrace = freezeDiagnosticTraceContext(
    getActiveDiagnosticTraceContext() ?? createDiagnosticTraceContext(),
  );
  const runTrace = freezeDiagnosticTraceContext(createChildDiagnosticTraceContext(diagnosticTrace));
  const diagnosticRunBase = {
    runId: params.runId,
    ...(params.agentId && { agentId: params.agentId }),
    ...(params.sessionKey && { sessionKey: params.sessionKey }),
    ...(params.sessionId && { sessionId: params.sessionId }),
    provider: params.provider,
    model: params.modelId,
    trigger: params.trigger,
    ...((params.messageChannel ?? params.messageProvider)
      ? { channel: params.messageChannel ?? params.messageProvider }
      : {}),
    trace: runTrace,
  };
  emitTrustedDiagnosticEvent({
    type: "run.started",
    ...diagnosticRunBase,
  });
  const startedAt = Date.now();
  let completed = false;
  const emitCompleted: EmitDiagnosticRunCompleted = (outcome, err, extra) => {
    if (completed) {
      return;
    }
    completed = true;
    const failed = err != null && outcome !== "blocked";
    const errorMessage = failed ? diagnosticErrorMessage(err) : undefined;
    // Mirror the CLI run lifecycle: content is stored, gated, and bounded once
    // at completion; the exporter re-checks the policy before span placement.
    const contentPolicy = resolveDiagnosticModelContentCapturePolicy(getRuntimeConfigSnapshot());
    const messageContent: { userPrompt?: string; finalResponse?: string } | undefined =
      (contentPolicy.inputMessages && params.prompt) ||
      (contentPolicy.outputMessages && extra?.finalResponse)
        ? {
            ...(contentPolicy.inputMessages && params.prompt
              ? { userPrompt: truncateDiagnosticContent(params.prompt) }
              : {}),
            ...(contentPolicy.outputMessages && extra?.finalResponse
              ? { finalResponse: truncateDiagnosticContent(extra.finalResponse) }
              : {}),
          }
        : undefined;
    emitTrustedDiagnosticEventWithPrivateData(
      {
        type: "run.completed",
        ...diagnosticRunBase,
        durationMs: Date.now() - startedAt,
        outcome,
        ...(extra?.blockedBy ? { blockedBy: extra.blockedBy } : {}),
        ...(failed ? { errorCategory: diagnosticErrorCategory(err) } : {}),
      },
      errorMessage || messageContent
        ? {
            ...(errorMessage ? { errorMessage } : {}),
            ...(messageContent ? { messageContent } : {}),
          }
        : undefined,
    );
  };
  return { diagnosticTrace, runTrace, emitCompleted };
}

/**
 * Rewrites injected context file paths when a bootstrap assembled in one
 * workspace is replayed in another. Files outside the source workspace keep
 * their original absolute path to avoid manufacturing unsafe relative paths.
 */
export function remapInjectedContextFilesToWorkspace(params: {
  files: EmbeddedContextFile[];
  sourceWorkspaceDir: string;
  targetWorkspaceDir: string;
}): EmbeddedContextFile[] {
  if (params.sourceWorkspaceDir === params.targetWorkspaceDir) {
    return params.files;
  }
  return params.files.map((file) => {
    const relative = path.relative(params.sourceWorkspaceDir, file.path);
    return !isPathRelativeEscape(relative)
      ? {
          ...file,
          path:
            relative === ""
              ? params.targetWorkspaceDir
              : path.join(params.targetWorkspaceDir, relative),
        }
      : file;
  });
}
