import { measuredRequestPressure } from "@openclaw/ai/internal/openai";
import type { FirstStreamEventInternalOptions } from "@openclaw/ai/internal/runtime";
import { sanitizeForLog } from "../../../../packages/terminal-core/src/ansi.js";
import { resolveDiagnosticModelContentCapturePolicy } from "../../../infra/diagnostic-llm-content.js";
import { DEFAULT_UNDICI_STREAM_TIMEOUT_MS } from "../../../infra/net/undici-global-dispatcher.js";
import type { AssistantMessage } from "../../../llm/types.js";
import type { DiagnosticEmbeddedRunOwner } from "../../../logging/diagnostic-run-activity.js";
import { resolveToolCallArgumentsEncoding } from "../../../plugins/provider-model-compat.js";
import {
  assertOperatorModelAllowed,
  readRunOperatorAuthority,
} from "../../admitted-run-context.js";
import { isAgentToolExecutionAvailable } from "../../agent-tool-availability.js";
import { getToolDefinitionSource } from "../../agent-tool-definition-adapter.js";
import { shouldAllowProviderOwnedThinkingReplay } from "../../embedded-agent-helpers/turns.js";
import { mayHoldPartialMeasurement, readSiblingModel } from "../../harness/context-handoff.js";
import { modelRunOutputObservers } from "../../model-run-output-observers.js";
import { wrapStreamFnTextTransforms } from "../../plugin-text-transforms.js";
import { resolveModelCallUrgency } from "../../run-trigger.js";
import { calculateContextTokens, type StreamFn } from "../../runtime/index.js";
import { SessionForkContextLimitError } from "../../session-fork-result.js";
import {
  createFixedRequestTokenEstimator,
  SAFETY_MARGIN,
  type FixedRequestTokenPressure,
} from "../../sessions/context-token-pressure.js";
import { sessionManagerReadTranscriptBranch } from "../../sessions/session-manager-view-types.js";
import { withSessionManagerWrite } from "../../sessions/session-manager-write-admission.js";
import { resolveAgentTimeoutMs } from "../../timeout.js";
import type { NormalizedUsage } from "../../usage.js";
import { settleRecreatedNotice } from "../../worktrees/recreated-notice.js";
import { isHistoryLimitSessionKey } from "../history.js";
import { log } from "../logger.js";
import {
  createPromptCacheRequestObserver,
  formatPromptCacheDropReason,
  shouldWarnPromptCacheDrop,
  type MeasuredRequestContext,
} from "../prompt-cache-request-observer.js";
import { checkpointSummaryRequest, getProviderPromptState } from "../provider-prompt-state.js";
import { parseSystemPromptRouteKey, readReservedMcpNames } from "../session-prompt-state.js";
import { readToolCheckpointSource } from "../session-tool-checkpoint.js";
import { repairRejectedThinkingReplayInSessionManager } from "../thinking-replay-repair.js";
import {
  dropReasoningFromHistory,
  dropThinkingBlocks,
  wrapAnthropicStreamWithRecovery,
} from "../thinking.js";
import { createHtmlEntityToolCallArgumentDecodingWrapper } from "../tool-call-argument-decoding.js";
import type { EmbeddedAttemptExecutionPhaseInput } from "./attempt-execution-types.js";
import {
  createYieldAbortedResponse,
  isSessionsYieldAbortReason,
} from "./attempt-sessions-yield.js";
import { wrapStreamFnHandleSensitiveStopReason } from "./attempt-stop-reason-recovery.js";
import {
  sanitizeReplayToolCallIdsForStream,
  shouldApplyReplayToolCallIdSanitizer,
  wrapStreamFnSanitizeMalformedToolCalls,
} from "./attempt-tool-call-replay-sanitization.js";
import { wrapStreamFnTrimToolCallNames } from "./attempt-tool-call-stream-normalization.js";
import { wrapStreamFnPromoteStandaloneTextToolCalls } from "./attempt-tool-call-text-promotion.js";
import { wrapStreamFnWithDiagnosticModelCallEvents } from "./attempt.model-diagnostic-events.js";
import {
  shouldRepairMalformedToolCallArguments,
  wrapStreamFnRepairMalformedToolCallArguments,
} from "./attempt.tool-call-argument-repair.js";
import {
  resolveLlmFirstEventTimeoutMs,
  resolveLlmIdleTimeoutMs,
  streamWithIdleTimeout,
} from "./llm-idle-timeout.js";
import { wrapStreamFnWithMessageTransform } from "./message-transform-stream-wrapper.js";
import {
  findMeasuredReply,
  resolvePersistedRequestAnchor,
  type RequestContextObservation,
} from "./preemptive-compaction.js";
import { requestImagePressure } from "./request-image-pressure.js";

export function installEmbeddedAttemptStreamGuards(
  input: EmbeddedAttemptExecutionPhaseInput,
  callbacks: {
    onRejectedProviderReplayRepaired: () => void;
    onIdleTimeout: (error: Error) => void;
    diagnosticOwner: DiagnosticEmbeddedRunOwner;
  },
) {
  const { attempt } = input;
  const {
    agentSession: { activeSession: session },
    anthropicPayloadLogger,
    cacheTrace,
    contextGuards,
    isOpenAIResponsesApi,
    sessionManager,
    state: { systemPromptText },
    transcriptPolicy,
    transport: {
      effectiveAgentTransport,
      effectivePromptCacheRetention,
      streamStrategy,
      providerTextTransforms,
    },
  } = input.prepared.sessionRuntime;
  const { liveAllowedToolNames, replayAllowedToolNames } =
    input.prepared.toolCatalog.toolSearchRunPlan;
  const installStreamWrapper = <Args extends unknown[]>(
    wrapper: (stream: StreamFn, ...args: Args) => StreamFn,
    ...args: Args
  ) => {
    session.agent.streamFn = wrapper(session.agent.streamFn, ...args);
  };
  const { sessionAgentId } = input.setup;
  const { signal: abortSignal } = input.runAbortController;
  const operatorAuthority = readRunOperatorAuthority(attempt);
  if (operatorAuthority) {
    const providerStream = session.agent.streamFn;
    session.agent.streamFn = (model, context, options) => {
      assertOperatorModelAllowed(operatorAuthority, {
        provider: attempt.provider,
        model: attempt.modelId,
      });
      return providerStream(model, context, options);
    };
  }
  const repairRejectedThinkingReplay = async (): Promise<void> => {
    try {
      await withSessionManagerWrite(sessionManager, async () => {
        abortSignal.throwIfAborted();
        const repair = await repairRejectedThinkingReplayInSessionManager({
          sessionManager,
          sessionFile: attempt.sessionFile,
          sessionId: attempt.sessionId,
          sessionKey: attempt.sessionKey,
          agentId: sessionAgentId,
        });
        if (repair.repaired) {
          callbacks.onRejectedProviderReplayRepaired();
          return;
        }
        log.warn(
          `[session-recovery] provider rejected thinking replay but transcript repair made no changes: ` +
            `sessionId=${session.sessionId} reason=${repair.reason ?? "unknown"}`,
        );
      });
    } catch (error) {
      log.warn(
        `[session-recovery] unable to repair rejected thinking replay: ` +
          `sessionId=${session.sessionId} error=${String(error)}`,
      );
    }
  };
  const providerPromptState = getProviderPromptState(attempt.runId);
  const turnFacts =
    `trigger=${attempt.trigger ?? "unknown"} ` +
    `provenance=${attempt.inputProvenance?.kind ?? "none"}${attempt.inputProvenance?.sourceTool ? `:${attempt.inputProvenance.sourceTool}` : ""} ` +
    `replyMode=${attempt.sourceReplyDeliveryMode ?? "unset"} ` +
    `senderIsOwner=${attempt.senderIsOwner ?? "unset"}`;
  const cacheObserver = createPromptCacheRequestObserver(
    {
      turn: turnFacts,
      sessionId: attempt.sessionId,
      sessionKey: attempt.sessionKey,
      promptCacheKey: attempt.promptCacheKey,
      cacheRetention: effectivePromptCacheRetention,
      streamStrategy,
      transport: effectiveAgentTransport,
      prepareHistoryPressure: attempt.sessionForkRequest !== undefined,
      getSystemPromptSeries: () => input.prepared.sessionRuntime.state.systemPromptSeries,
    },
    (observation, snapshot) => {
      if (observation.broke) {
        const reason = formatPromptCacheDropReason(observation);
        log[shouldWarnPromptCacheDrop(observation) ? "warn" : "debug"](
          `[prompt-cache] cache read dropped ${observation.previousReusable} -> ${observation.cacheRead} ` +
            `(previous read ${observation.previousCacheRead ?? 0} + write ${observation.previousCacheWrite ?? 0}) ` +
            `runId=${attempt.runId} request=${observation.requestIndex} for ${snapshot.provider}/${snapshot.modelId} via ${streamStrategy}; ${reason}; ` +
            `requestGapMs=${observation.requestGapMs ?? "unknown"} promptTokens=${observation.promptTokens ?? "unknown"} ` +
            `responseId=${observation.responseId ?? "unknown"} sessionId=${attempt.sessionId} ` +
            `${turnFacts} ` +
            (observation.systemPromptSeries
              ? `systemPromptSeries=${observation.systemPromptSeries} `
              : "") +
            `providerPrefix=${observation.providerPrefix ?? "unavailable"} ` +
            `requests=${JSON.stringify(observation.requests)}`,
        );
      }
      cacheTrace?.recordStage("cache:result", { options: { ...observation } });
    },
    (request) => {
      cacheTrace?.recordStage("cache:state", {
        options: { ...request, previousCacheRead: request.previousCacheRead ?? undefined },
      });
    },
  );
  if (cacheTrace) {
    cacheTrace.recordStage("session:loaded", {
      messages: session.messages,
      system: systemPromptText,
      note: "after session create",
    });
    session.agent.streamFn = cacheTrace.wrapStreamFn(session.agent.streamFn);
  }

  if (transcriptPolicy.dropThinkingBlocks || transcriptPolicy.dropReasoningFromHistory) {
    installStreamWrapper(wrapStreamFnWithMessageTransform, (messages) => {
      const reasoningSanitized = transcriptPolicy.dropReasoningFromHistory
        ? dropReasoningFromHistory(messages)
        : messages;
      return transcriptPolicy.dropThinkingBlocks
        ? dropThinkingBlocks(reasoningSanitized)
        : reasoningSanitized;
    });
  }
  if (
    transcriptPolicy.preserveSignatures ||
    transcriptPolicy.dropThinkingBlocks ||
    transcriptPolicy.dropReasoningFromHistory
  ) {
    installStreamWrapper(wrapAnthropicStreamWithRecovery, {
      id: session.sessionId,
      onRecoveredAnthropicThinking: repairRejectedThinkingReplay,
    });
  }

  const replayToolCallIdSanitizerDecision = {
    sanitizeToolCallIds: transcriptPolicy.sanitizeToolCallIds,
    toolCallIdMode: transcriptPolicy.toolCallIdMode,
    isOpenAIResponsesApi,
  };
  const replayToolCallIdMode = shouldApplyReplayToolCallIdSanitizer(
    replayToolCallIdSanitizerDecision,
  )
    ? replayToolCallIdSanitizerDecision.toolCallIdMode
    : undefined;
  let normalizeToolCallIds: Parameters<typeof wrapStreamFnWithMessageTransform>[1] | undefined;
  if (replayToolCallIdMode) {
    normalizeToolCallIds = (messages, model) =>
      sanitizeReplayToolCallIdsForStream({
        messages,
        mode: replayToolCallIdMode,
        allowedToolNames: replayAllowedToolNames,
        preserveNativeAnthropicToolUseIds: transcriptPolicy.preserveNativeAnthropicToolUseIds,
        duplicateToolCallIdStyle: transcriptPolicy.duplicateToolCallIdStyle,
        preserveReplaySafeThinkingToolCallIds: shouldAllowProviderOwnedThinkingReplay({
          modelApi: model.api,
          provider: attempt.provider,
          policy: transcriptPolicy,
        }),
        repairToolUseResultPairing: transcriptPolicy.repairToolUseResultPairing,
      });
  }

  const innerStreamFn = session.agent.streamFn;
  session.agent.streamFn = (model, context, options) => {
    if (
      input.lifecycle.readYieldState().yieldDetected &&
      abortSignal.aborted &&
      isSessionsYieldAbortReason(abortSignal.reason)
    ) {
      return createYieldAbortedResponse(model);
    }
    return innerStreamFn(model, context, options);
  };

  installStreamWrapper(
    wrapStreamFnSanitizeMalformedToolCalls,
    replayAllowedToolNames,
    transcriptPolicy,
    attempt.provider,
    attempt.runtimePlan?.auth.forwardedAuthProfileId,
  );
  const toolCallGuard = {
    unknownToolThreshold: 10,
    isCallable(name: string) {
      const definition = session.getToolDefinition?.(name);
      return definition
        ? input.prepared.promptToolPolicy.current.callableToolNames.includes(name) &&
            isAgentToolExecutionAvailable(getToolDefinitionSource(definition) ?? definition)
        : undefined;
    },
    get reservedToolNames() {
      const fork = attempt.memoryFlushPin ?? attempt.sessionForkRequest?.pin;
      const state = input.prepared.sessionRuntime.sessionPromptState;
      const pin = fork ?? state?.pendingToolSurface ?? state?.toolSurface;
      return pin && readReservedMcpNames(pin);
    },
  };
  let lastReplyScrubbedEndingToolName: string | undefined;
  let lastReplyOpenToolNames: string[] = [];
  installStreamWrapper(
    wrapStreamFnPromoteStandaloneTextToolCalls,
    liveAllowedToolNames,
    (scrubbed, open) => {
      lastReplyScrubbedEndingToolName = scrubbed;
      lastReplyOpenToolNames = open;
    },
    toolCallGuard,
  );
  installStreamWrapper(
    wrapStreamFnTrimToolCallNames,
    liveAllowedToolNames,
    toolCallGuard,
    replayToolCallIdMode,
  );

  if (
    shouldRepairMalformedToolCallArguments({
      provider: attempt.provider,
      modelApi: attempt.model.api,
    })
  ) {
    installStreamWrapper(wrapStreamFnRepairMalformedToolCallArguments);
  }

  if (resolveToolCallArgumentsEncoding(attempt.model) === "html-entities") {
    installStreamWrapper(createHtmlEntityToolCallArgumentDecodingWrapper);
  }

  if (providerTextTransforms?.output?.length) {
    session.agent.streamFn = wrapStreamFnTextTransforms({
      streamFn: session.agent.streamFn,
      output: providerTextTransforms.output,
    });
  }

  if (anthropicPayloadLogger) {
    session.agent.streamFn = anthropicPayloadLogger.wrapStreamFn(session.agent.streamFn);
  }
  installStreamWrapper(wrapStreamFnHandleSensitiveStopReason);

  const configuredRunTimeoutMs = resolveAgentTimeoutMs({
    cfg: attempt.config,
  });
  const resolvedRunTimeoutMs =
    attempt.runTimeoutOverrideMs ??
    (attempt.timeoutMs !== configuredRunTimeoutMs ? attempt.timeoutMs : undefined);
  const timeoutOptions = {
    cfg: attempt.config,
    runTimeoutMs: resolvedRunTimeoutMs,
    modelRequestTimeoutMs: attempt.model.requestTimeoutMs,
    model: { baseUrl: attempt.model.baseUrl, id: attempt.modelId, provider: attempt.provider },
  };
  const idleTimeoutMs = resolveLlmIdleTimeoutMs({ ...timeoutOptions, trigger: attempt.trigger });
  const firstEventTimeoutMs = resolveLlmFirstEventTimeoutMs(timeoutOptions);
  if (idleTimeoutMs > 0 || firstEventTimeoutMs > 0) {
    installStreamWrapper(
      streamWithIdleTimeout,
      idleTimeoutMs > 0 ? idleTimeoutMs : firstEventTimeoutMs,
      (error) => callbacks.onIdleTimeout(error),
      {
        runId: attempt.runId,
        watchdogAttempt: callbacks.diagnosticOwner.watchdogAttempt,
        scope: idleTimeoutMs > 0 ? "creation-and-gaps" : "creation-only",
      },
    );
  }
  if (firstEventTimeoutMs > 0) {
    const baseStreamFn = session.agent.streamFn;
    session.agent.streamFn = (model, context, options) => {
      const optionsWithFirstEvent = options as FirstStreamEventInternalOptions | undefined;
      return baseStreamFn(model, context, {
        ...options,
        firstEventTimeoutMs: optionsWithFirstEvent?.firstEventTimeoutMs ?? firstEventTimeoutMs,
        onFirstEventTimeout: optionsWithFirstEvent?.onFirstEventTimeout ?? callbacks.onIdleTimeout,
      } as typeof options);
    };
  }
  const modelCallSequence = (attempt.modelCallSequence ??= { value: 0 });
  const firstModelCallNumber = modelCallSequence.value + 1;
  let providerRequestStartedAt: number | undefined;
  let boundaryCompaction: { summaryStarted: boolean } | undefined;
  let modelResponseTerminal = false;
  let activeModelCallId: string | undefined;
  const emitModelDispatch = () => {
    input.setup.prepStages.mark("model-dispatch");
    input.setup.emitPrepStageSummary("model-dispatch");
  };
  const { providerRetry } = input.prepared;
  installStreamWrapper(wrapStreamFnWithDiagnosticModelCallEvents, {
    config: attempt.config,
    runId: attempt.runId,
    agentId: sessionAgentId,
    priority: resolveModelCallUrgency(attempt) === "foreground" ? "interactive" : "background",
    ...(attempt.sessionKey && { sessionKey: attempt.sessionKey }),
    ...(attempt.sessionId && { sessionId: attempt.sessionId }),
    provider: attempt.provider,
    model: attempt.modelId,
    api: attempt.model.api,
    transport: effectiveAgentTransport,
    providerRetryMaxRetries: providerRetry.maxRetries,
    headersTimeoutMs: providerRetry.timeoutMs,
    requestTimeoutMs:
      idleTimeoutMs || Math.min(attempt.timeoutMs, DEFAULT_UNDICI_STREAM_TIMEOUT_MS),
    ...(attempt.contextWindowInfo?.tokens
      ? { contextTokenBudget: attempt.contextWindowInfo.tokens }
      : {}),
    ...(attempt.contextWindowInfo?.source
      ? { contextWindowSource: attempt.contextWindowInfo.source }
      : {}),
    ...(attempt.contextWindowInfo?.referenceTokens
      ? { contextWindowReferenceTokens: attempt.contextWindowInfo.referenceTokens }
      : {}),
    trace: input.diagnostics.runTrace,
    contentCapture: resolveDiagnosticModelContentCapturePolicy(attempt.config),
    nextCallId: () => `${attempt.runId}:model:${(modelCallSequence.value += 1)}`,
    ownerGeneration: callbacks.diagnosticOwner.generation,
    diagnosticOwner: callbacks.diagnosticOwner,
    onAgentEvent: attempt.onAgentEvent,
    onSucceeded: contextGuards.recordCacheTouch,
    onOutputDelta:
      attempt.onMemoryFlushModelProgress ??
      (attempt.modelRun
        ? modelRunOutputObservers.get(attempt.admittedRunContext.operationalRunInstance)
        : undefined),
    onReplyUsage: attempt.onReplyUsage,
    onTerminal: () => {
      modelResponseTerminal = true;
    },
    onFinished: (callId) => {
      if (activeModelCallId === callId) {
        activeModelCallId = undefined;
      }
    },
    onStarted: (callId) => {
      activeModelCallId = callId;
      modelResponseTerminal = false;
      if (boundaryCompaction) {
        boundaryCompaction.summaryStarted ||= checkpointSummaryRequest.getStore() === true;
      } else if (modelCallSequence.value === firstModelCallNumber) {
        if (providerRequestStartedAt !== undefined) {
          input.setup.recordPrepWait?.(
            "model-dispatch.provider-request-preparation",
            providerRequestStartedAt,
          );
        }
        emitModelDispatch();
      }
      if (!boundaryCompaction) {
        settleRecreatedNotice(attempt.sessionKey, attempt);
      }
      attempt.onExecutionPhase?.({
        phase: "model_call_started",
        provider: attempt.provider,
        model: attempt.modelId,
        firstModelCallStarted: true,
      });
    },
    suppressPluginHooks: attempt.operation === "settled-tool-finalization",
  });
  const replyKey = (reply: {
    responseId?: string;
    timestamp: number;
    usage?: { totalTokens?: number };
  }) => `${reply.responseId}:${reply.timestamp}:${reply.usage?.totalTokens}`;
  const findStoredReply = (
    { messages }: Parameters<StreamFn>[1],
    model: Pick<Parameters<StreamFn>[0], "provider" | "id">,
  ) => {
    const measured = findMeasuredReply(messages, model);
    const entries = sessionManager[sessionManagerReadTranscriptBranch]();
    const isMeasured = (entry: (typeof entries)[number]) => {
      const stored = entry.type === "message" && findMeasuredReply([entry.message], model);
      return stored && measured && replyKey(stored) === replyKey(measured);
    };
    const index = entries.findIndex(isMeasured);
    if (index < 0 || index !== entries.findLastIndex(isMeasured)) {
      return undefined;
    }
    const ended = entries
      .slice(index)
      .some(({ type }) => type === "compaction" || type === "reset");
    return ended ? -1 : index;
  };
  const outdatedPrefixLength = (
    { messages }: Parameters<StreamFn>[1],
    model: Parameters<StreamFn>[0],
  ) => {
    const { restoredTools } = input.prepared.sessionRuntime.state;
    const reply = findStoredReply({ messages }, model);
    if (reply !== undefined) {
      return reply >= (restoredTools?.firstReply ?? 0) ? 0 : messages.length;
    }
    const summary = session.messages.findLast(({ role }) => role === "compactionSummary");
    const changedAt = Math.max(
      ...[summary?.timestamp, restoredTools?.savedAt].map((time) => new Date(time ?? 0).getTime()),
    );
    return messages.findLastIndex(({ timestamp }) => timestamp <= changedAt) + 1;
  };
  const readSiblingRequest = (
    context: Parameters<StreamFn>[1],
    model: Parameters<StreamFn>[0],
    fixed = createFixedRequestTokenEstimator()(context),
  ) => {
    const sibling = readSiblingModel(context.messages, model);
    if (!sibling) {
      return undefined;
    }
    const entries = sessionManager[sessionManagerReadTranscriptBranch]();
    const reply = findStoredReply(context, sibling) ?? -1;
    const { pin } = readToolCheckpointSource(entries.slice(0, Math.max(reply, 0)));
    const sentTo = parseSystemPromptRouteKey(pin?.routeKey);
    if (
      typeof pin?.prefix !== "string" ||
      pin.toolPolicy !== input.prepared.sessionRuntime.state.toolPolicy ||
      sentTo?.provider !== model.provider ||
      sentTo.model !== sibling.id ||
      sentTo.api !== model.api ||
      sentTo.baseUrl !== model.baseUrl
    ) {
      return undefined;
    }
    const sent = createFixedRequestTokenEstimator()({
      systemPrompt: pin.prefix,
      tools: pin.tools,
    });
    const growth = fixed.systemTokens + fixed.toolTokens - sent.systemTokens - sent.toolTokens;
    return { model: sibling, growth: Math.ceil(Math.max(0, growth) * SAFETY_MARGIN) };
  };
  const restoreRecordedUsage = (messages: Parameters<StreamFn>[1]["messages"], from: number) => {
    const unmeasured = new Set(
      messages
        .slice(from)
        .filter((message) => message.role === "assistant" && !message.usage?.contextUsage),
    );
    if (unmeasured.size === 0) {
      return messages;
    }
    const recorded = new Map(
      sessionManager[sessionManagerReadTranscriptBranch]().flatMap((entry) =>
        entry.type === "message" && entry.message.role === "assistant"
          ? [[replyKey(entry.message), entry.message.usage] as const]
          : [],
      ),
    );
    return messages.map((message) => {
      const usage =
        message.role === "assistant" && unmeasured.has(message)
          ? recorded.get(replyKey(message))
          : undefined;
      return usage ? Object.assign({}, message, { usage }) : message;
    });
  };
  const hasImage = ({ content }: Parameters<StreamFn>[1]["messages"][number]) =>
    Array.isArray(content) && content.some(({ type }) => type === "image");
  const historyKey = attempt.sandboxSessionKey ?? attempt.sessionKey;
  const replaysWholeHistory =
    (attempt.config?.plugins?.slots?.contextEngine ?? "legacy") === "legacy" &&
    historyKey !== undefined &&
    !isHistoryLimitSessionKey(historyKey) &&
    !sessionManager.getHeader()?.inheritedThrough?.length;
  return {
    normalizeToolCallIds,
    measureRequestBoundaryCompaction: async (compact: () => Promise<void>) => {
      if (modelCallSequence.value >= firstModelCallNumber || !input.setup.recordPrepWait) {
        return compact();
      }
      const startedAt = Date.now();
      const timing = { summaryStarted: false };
      boundaryCompaction = timing;
      let completed = false;
      try {
        await compact();
        completed = true;
      } finally {
        boundaryCompaction = undefined;
        input.setup.recordPrepWait(
          timing.summaryStarted
            ? "model-dispatch.compaction-summary"
            : "model-dispatch.compaction-check",
          startedAt,
        );
        if (!completed || modelCallSequence.value >= firstModelCallNumber) {
          emitModelDispatch();
        }
      }
    },
    startProviderRequestPreparation: () => {
      if (modelCallSequence.value < firstModelCallNumber) {
        providerRequestStartedAt = Date.now();
      }
    },
    onModelRequest: async (
      model: Parameters<StreamFn>[0],
      context: Parameters<StreamFn>[1],
      signal?: AbortSignal,
      fixedTokenPressure?: FixedRequestTokenPressure,
      extendsRequest?: MeasuredRequestContext,
    ) => {
      const previous = cacheObserver.getContextUsage();
      const measurePrepWait = modelCallSequence.value < firstModelCallNumber;
      const cacheStartedAt = measurePrepWait ? Date.now() : undefined;
      const request = await cacheObserver.onModelRequest(model, context, signal);
      if (cacheStartedAt !== undefined) {
        input.setup.recordPrepWait?.("model-dispatch.prompt-cache", cacheStartedAt);
      }
      const adjacent = previous?.requestIndex === request.requestIndex - 1;
      const { restoredTools } = input.prepared.sessionRuntime.state;
      const route = `${model.provider}/${model.id}`;
      const findStartAnchor = () => {
        const recorded = () => sessionManager.buildSessionContext().messages;
        const sibling = readSiblingRequest(context, model, fixedTokenPressure);
        const kept = !sibling && request.prefixUnchanged;
        const rejected = kept
          ? undefined
          : !sibling &&
              request.requestGapMs !== undefined &&
              !request.prefixRejections.includes("model")
            ? `changed:${request.prefixRejections.join("+")}`
            : !replaysWholeHistory
              ? "partial-history"
              : !sibling && !restoredTools
                ? "tools-not-restored"
                : !sibling &&
                    !(context.tools ?? []).every(({ name }) => restoredTools?.names.has(name))
                  ? "new-tool"
                  : context.messages.some(hasImage)
                    ? "image"
                    : mayHoldPartialMeasurement(recorded(), model)
                      ? "partial-measurement"
                      : undefined;
        if (rejected || (!sibling && request.systemPromptSeries !== "pinned")) {
          return rejected ?? `system-prompt:${request.systemPromptSeries}`;
        }
        const from = kept
          ? request.minimumAnchorIndex
          : sibling
            ? 0
            : outdatedPrefixLength(context, model);
        const messages = kept ? restoreRecordedUsage(context.messages, from) : context.messages;
        const usable = resolvePersistedRequestAnchor(messages, sibling?.model ?? model, from);
        return usable
          ? { ...usable, contextTokens: usable.contextTokens + (sibling?.growth ?? 0) }
          : `no-usable-reply-from:${from}`;
      };
      const anchor =
        extendsRequest ??
        (adjacent && request.prefixUnchanged ? previous : undefined) ??
        (request.requestIndex === 1 ? findStartAnchor() : undefined);
      const previousRequest = typeof anchor === "string" ? undefined : anchor;
      const accountingStartedAt = measurePrepWait ? Date.now() : undefined;
      const pressure = await contextGuards.observeRequestPressure({
        context,
        fixedTokenPressure,
        previousRequest,
      });
      const estimated = pressure.estimatedPromptTokens;
      if (typeof anchor === "string" && estimated * 2 >= (attempt.contextTokenBudget ?? 0)) {
        const counted = context.messages.findLast(
          (message) =>
            message.role === "assistant" &&
            `${message.provider}/${message.model}` === route &&
            message.usage?.contextUsage?.state === "available",
        );
        log.info(
          `[context-pressure] provider count not reused: runId=${sanitizeForLog(attempt.runId)} reason=${anchor} ` +
            `counted-in-request=${counted?.role === "assistant" ? calculateContextTokens(counted.usage) : "none"} estimated=${estimated}`,
        );
      }
      const onContextLimit = attempt.sessionForkRequest?.onContextLimit;
      if (onContextLimit) {
        const window = Math.min(
          attempt.contextTokenBudget ?? Number.POSITIVE_INFINITY,
          model.contextWindow ?? Number.POSITIVE_INFINITY,
        );
        if (pressure.estimatedPromptTokens >= window) {
          onContextLimit(request.requestIndex === 1 ? window : undefined);
          throw new SessionForkContextLimitError();
        }
      }
      if (accountingStartedAt !== undefined) {
        input.setup.recordPrepWait?.("model-dispatch.context-accounting", accountingStartedAt);
      }
      if (model.api === "openai-completions") {
        measuredRequestPressure.set(
          model,
          context,
          previousRequest && previousRequest.contextTokens > 0
            ? pressure.estimatedPromptTokens
            : undefined,
        );
      }
      return {
        previousRequest,
        projectedPressure:
          requestImagePressure(attempt.model) === requestImagePressure(model)
            ? pressure
            : undefined,
      } satisfies RequestContextObservation;
    },
    onModelUsage: (
      usage: NormalizedUsage | undefined,
      identity?: Pick<AssistantMessage, "responseId" | "turnId">,
    ) => {
      if (modelResponseTerminal) {
        modelResponseTerminal = false;
        cacheObserver.onModelUsage(usage, providerPromptState.lastAttempt, identity);
      }
    },
    getPromptCacheObservation: cacheObserver.getObservation,
    isModelCallActive: () => activeModelCallId !== undefined,
    lastReplyScrubbedEndingToolName: () => lastReplyScrubbedEndingToolName,
    lastReplyOpenToolNames: () => lastReplyOpenToolNames,
  };
}
