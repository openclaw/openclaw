import { formatToolAggregate } from "../auto-reply/tool-meta.js";
import { createAbortError } from "../infra/abort-signal.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { parseInlineDirectives } from "../utils/directive-tags.js";
import { isDeliverableMessageChannel, normalizeMessageChannel } from "../utils/message-channel.js";
import { EmbeddedBlockChunker } from "./embedded-agent-block-chunker.js";
import { MAX_MESSAGING_HISTORY_ENTRIES } from "./embedded-agent-messaging-history.js";
import { hasCommittedMessagingToolDeliveryEvidence } from "./embedded-agent-runner/delivery-evidence.js";
import { mergeEmbeddedRunReplayState } from "./embedded-agent-runner/replay-state.js";
import { joinWithRunLivenessDeadline } from "./embedded-agent-runner/run/abortable.js";
import { installToolAuthoredSourceReplyTerminalHook } from "./embedded-agent-runner/run/message-tool-terminal.js";
import { consumeEmbeddedToolReceipt } from "./embedded-agent-runner/tool-send-receipts.js";
import { runBestEffortCallback } from "./embedded-agent-subscribe.callback.js";
import { createEmbeddedAgentSessionEventHandler } from "./embedded-agent-subscribe.handlers.js";
import { readPendingToolMediaReply } from "./embedded-agent-subscribe.handlers.messages.replies.js";
import { cleanupRunToolStartData } from "./embedded-agent-subscribe.handlers.tools.start.js";
import type { EmbeddedAgentSubscribeContext } from "./embedded-agent-subscribe.handlers.types.js";
import { createEmbeddedModelState } from "./embedded-agent-subscribe.model-state.js";
import { createReplyDelivery } from "./embedded-agent-subscribe.reply-delivery.js";
import { EmbeddedAgentSubscribeState } from "./embedded-agent-subscribe.run-state.js";
import { createStreamRendering } from "./embedded-agent-subscribe.stream-rendering.js";
import { createEmbeddedToolLifecycleRunner } from "./embedded-agent-subscribe.tool-lifecycle.js";
import type { SubscribeEmbeddedAgentSessionParams } from "./embedded-agent-subscribe.types.js";
import {
  extractToolResultMediaArtifact,
  filterToolResultMediaUrls,
} from "./embedded-agent-tool-media.js";
import {
  createAssistantStreamBlockState,
  stripDowngradedToolCallText,
} from "./embedded-agent-utils.js";
import { sessionManagerReadTranscriptStart } from "./sessions/session-manager-current-turn.js";
import { setSessionModelUsageSink } from "./sessions/session-model-usage.js";
import { ToolActivityPresentation } from "./tool-activity-presentation.js";
import { type ToolErrorSummary, UNCONFIRMED_APPROVAL_DELIVERY } from "./tool-error-summary.js";

const embeddedLog = createSubsystemLogger("agent/embedded");

function resolveEmbeddedAgentSessionLogger(messageChannel?: string) {
  const normalizedChannel = normalizeMessageChannel(messageChannel);
  if (normalizedChannel && isDeliverableMessageChannel(normalizedChannel)) {
    return createSubsystemLogger(`gateway/channels/${normalizedChannel}`);
  }
  return embeddedLog;
}

export function subscribeEmbeddedAgentSession(input: SubscribeEmbeddedAgentSessionParams) {
  let params = input;
  const onAgentEvent = params.onAgentEvent;
  if (onAgentEvent) {
    let transcriptStartPublished = false;
    const sessionManager = params.session.sessionManager;
    params = {
      ...params,
      onAgentEvent: (event) => {
        if (
          transcriptStartPublished ||
          (event.stream === "lifecycle" && typeof event.data.phase !== "string")
        ) {
          return onAgentEvent(event);
        }
        const transcriptStart = sessionManager[sessionManagerReadTranscriptStart]();
        transcriptStartPublished = true;
        return onAgentEvent({
          ...event,
          transcriptStart,
        });
      },
    };
  }
  const log = resolveEmbeddedAgentSessionLogger(params.messageChannel);
  const toolResultFormat = params.toolResultFormat ?? "markdown";
  const useMarkdown = toolResultFormat === "markdown";
  const state = new EmbeddedAgentSubscribeState(params);
  const {
    captureModelEvent,
    recordAuxiliaryUsage,
    getUsageTotals,
    getLastAssistantUsage,
    getCurrentAttemptAssistant,
    hasSuccessfulModelResponse,
  } = createEmbeddedModelState(params, log);
  let compactionCount = 0;
  let compactionRetry: Deferred | undefined;
  const assistantTexts = state.assistantTexts;
  const toolMetas = state.toolMetas;
  const toolMetaById = state.toolMetaById;
  const toolSummaryById = state.toolSummaryById;
  const messagingToolSentTexts = state.messagingToolSentTexts;
  const messagingToolSentTargets = state.messagingToolSentTargets;
  const messagingToolSentMediaUrls = state.messagingToolSentMediaUrls;
  const messagingToolSourceReplyPayloads = state.messagingToolSourceReplyPayloads;
  const didSendViaMessagingTool = () =>
    hasCommittedMessagingToolDeliveryEvidence({
      messagingToolSentTexts,
      messagingToolSentMediaUrls,
      messagingToolSentTargets,
    });
  const replyDelivery = createReplyDelivery({ params, state, log });
  const {
    clearAssistantStream,
    clearDeferredBlockReplies,
    emitAssistantStreamData,
    emitBlockReply,
    finalizeAssistantTexts,
    flushAssistantStream,
    noteLastAssistant,
    releaseDeferredReplies,
  } = replyDelivery;

  const trimMessagingToolSent = () => {
    if (messagingToolSentTexts.length > MAX_MESSAGING_HISTORY_ENTRIES) {
      const overflow = messagingToolSentTexts.length - MAX_MESSAGING_HISTORY_ENTRIES;
      messagingToolSentTexts.splice(0, overflow);
    }
    for (const history of [
      state.currentSourceMessagingToolSentTexts,
      messagingToolSentTargets,
      messagingToolSentMediaUrls,
      messagingToolSourceReplyPayloads,
    ]) {
      if (history.length > MAX_MESSAGING_HISTORY_ENTRIES) {
        history.splice(0, history.length - MAX_MESSAGING_HISTORY_ENTRIES);
      }
    }
  };

  const ensureCompactionPromise = () => {
    if (!compactionRetry) {
      compactionRetry = createDeferredCore();
      compactionRetry.promise.catch((err: unknown) => {
        log.debug(`compaction promise rejected (no waiter): ${String(err)}`);
      });
    }
  };

  const noteCompactionRetry = () => {
    state.pendingCompactionRetry += 1;
    ensureCompactionPromise();
  };

  const maybeResolveCompactionWait = () => {
    if (state.pendingCompactionRetry !== 0 || state.compactionInFlight) {
      return;
    }
    compactionRetry?.resolve();
    compactionRetry = undefined;
  };

  const resolveCompactionRetry = () => {
    if (state.pendingCompactionRetry <= 0) {
      return;
    }
    state.pendingCompactionRetry -= 1;
    maybeResolveCompactionWait();
  };

  const incrementCompactionCount = () => {
    compactionCount += 1;
  };
  const noteCompactionTokensAfter = (value: unknown) => {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      return;
    }
    state.lastCompactionTokensAfter = Math.floor(value);
  };

  const blockChunking = params.blockReplyChunking;
  const blockChunker = new EmbeddedBlockChunker(blockChunking);
  const shouldEmitToolResult = () =>
    typeof params.shouldEmitToolResult === "function"
      ? params.shouldEmitToolResult()
      : params.verboseLevel === "on" || params.verboseLevel === "full";
  const shouldEmitToolOutput = () =>
    typeof params.shouldEmitToolOutput === "function"
      ? params.shouldEmitToolOutput()
      : params.verboseLevel === "full";
  const emitToolResultMessage = (
    toolName: string | undefined,
    message: string,
    result?: unknown,
  ) => {
    if (!params.onToolResult) {
      return;
    }
    const parsed = parseInlineDirectives(message, {
      stripAudioTag: true,
      stripReplyTags: true,
    });
    const mediaArtifact = result ? extractToolResultMediaArtifact(result) : undefined;
    const filteredMediaUrls = filterToolResultMediaUrls(
      toolName,
      mediaArtifact?.mediaUrls ?? [],
      result,
      params.trustedLocalMediaToolNames,
    );
    if (
      params.sourceReplyDeliveryMode === "message_tool_only" &&
      parsed.text &&
      filteredMediaUrls.length === 0 &&
      didSendViaMessagingTool()
    ) {
      return;
    }
    if (!parsed.text && filteredMediaUrls.length === 0) {
      return;
    }
    runBestEffortCallback({
      label: "tool result",
      log,
      callback: () =>
        params.onToolResult?.({
          text: parsed.text,
          mediaUrls: filteredMediaUrls.length ? filteredMediaUrls : undefined,
          ...(mediaArtifact?.audioAsVoice ? { audioAsVoice: true } : {}),
        }),
    });
  };
  const emitToolSummary = (
    toolName: string | undefined,
    meta: string | undefined,
    commandBearing: boolean,
  ) => {
    const visibleMeta = params.verboseLevel === "full" || !commandBearing ? meta : undefined;
    const agg = formatToolAggregate(toolName, visibleMeta ? [visibleMeta] : undefined, {
      markdown: useMarkdown,
    });
    emitToolResultMessage(toolName, agg);
  };
  const emitToolOutput = (toolName?: string, meta?: string, output?: string, result?: unknown) => {
    if (!output) {
      return;
    }
    const agg = formatToolAggregate(toolName, meta ? [meta] : undefined, {
      markdown: useMarkdown,
    });
    const trimmed = output.trim();
    const formattedOutput = trimmed
      ? useMarkdown
        ? `\`\`\`txt\n${trimmed}\n\`\`\``
        : trimmed
      : "(no output)";
    const message = `${agg}\n${formattedOutput}`;
    emitToolResultMessage(toolName, message, result);
  };

  const streamRendering = createStreamRendering({
    params,
    state,
    log,
    blockChunker,
    emitBlockReply: replyDelivery.emitBlockReply,
    flushAssistantStream,
    pendingBlockReplyTasks: replyDelivery.pendingBlockReplyTasks,
    pushAssistantText: replyDelivery.pushAssistantText,
    shouldSkipAssistantText: replyDelivery.shouldSkipAssistantText,
  });

  const resetForCompactionRetry = () => {
    state.hadDeterministicSideEffect =
      state.hadDeterministicSideEffect === true ||
      didSendViaMessagingTool() ||
      state.successfulCronAdds > 0 ||
      state.acceptedSessionSpawns.length > 0 ||
      state.visibleBlockReplyCount > 0;
    assistantTexts.length = 0;
    state.answerSegments.length = 0;
    state.inputAnswer = undefined;
    state.keptAnswer = undefined;
    state.lastAssistant = undefined;
    state.lastAssistantTextMessageIndex = -1;
    state.lastAssistantTextContentIndex = undefined;
    state.lastAssistantTextItemId = undefined;
    state.lastAssistantTextNormalized = undefined;
    state.lastAssistantTextTrimmed = undefined;
    toolMetas.length = 0;
    toolMetaById.clear();
    toolSummaryById.clear();
    state.toolActivityPresentation = new ToolActivityPresentation();
    state.liveEditDiffStateById.clear();
    state.itemActiveIds.clear();
    state.itemStartedCount = 0;
    state.itemCompletedCount = 0;
    if (state.lastToolError?.mutatingAction !== true) {
      state.lastToolError = undefined;
    }
    messagingToolSentTexts.length = 0;
    state.currentSourceMessagingToolSentTexts.length = 0;
    messagingToolSentTargets.length = 0;
    messagingToolSentMediaUrls.length = 0;
    state.pendingToolMediaUrls = [];
    state.pendingToolMediaAttachments = [];
    state.pendingToolMediaTrustByUrl.clear();
    state.toolAutoDeliveryMediaUrls.clear();
    state.pendingToolAudioAsVoice = false;
    state.pendingToolMediaDeliveryFailed = false;
    state.visibleBlockReplyCount = 0;
    state.deferBlockReplyDelivery =
      typeof params.onBeforeTerminalDelivery === "function" &&
      params.deferTerminalDelivery !== false;
    clearAssistantStream();
    clearDeferredBlockReplies();
    state.deterministicApprovalPromptPending = false;
    state.deterministicApprovalPromptSent = false;
    state.lastDeliveredBlockReplyText = undefined;
    state.lastReasoningSent = undefined;
    state.toolExecutionSinceLastBlockReply = false;
    state.replayState = mergeEmbeddedRunReplayState(state.replayState, params.initialReplayState);
    state.livenessState = "working";
    streamRendering.resetAssistantMessageState(0);
  };

  const flushPartialAssistantText = () => {
    const text = state.deltaBuffer;
    if (!text) {
      return;
    }
    if (state.deltaBufferIsCommentary) {
      state.hasFlushedPartialText = false;
      return;
    }
    const visibleText = stripDowngradedToolCallText(
      streamRendering.stripBlockTags(text, createAssistantStreamBlockState(), { final: true }),
    ).trimEnd();
    if (assistantTexts.length > state.assistantTextBaseline || state.hasFlushedPartialText) {
      replyDelivery.replaceCurrentAssistantText(visibleText);
    } else if (visibleText) {
      replyDelivery.pushAssistantText(visibleText);
    }
    state.hasFlushedPartialText = Boolean(visibleText);
  };

  const ctx: EmbeddedAgentSubscribeContext = {
    ...streamRendering,
    params,
    state,
    log,
    blockChunking,
    blockChunker,
    hookRunner: params.hookRunner,
    builtinToolNames: params.builtinToolNames,
    trustedLocalMediaToolNames: params.trustedLocalMediaToolNames,
    noteLastAssistant,
    shouldEmitToolResult,
    shouldEmitToolOutput,
    emitToolSummary,
    emitToolOutput,
    emitAssistantStreamData,
    emitBlockReply,
    flushAssistantStream,
    releaseDeferredReplies,
    clearAssistantStream,
    clearDeferredBlockReplies,
    resetForCompactionRetry,
    finalizeAssistantTexts,
    trimMessagingToolSent,
    consumeToolSendReceipt: (toolCallId) =>
      consumeEmbeddedToolReceipt(params.session.sessionManager, toolCallId),
    ensureCompactionPromise,
    noteCompactionRetry,
    resolveCompactionRetry,
    maybeResolveCompactionWait,
    captureModelEvent,
    incrementCompactionCount,
    noteCompactionTokensAfter,
    getCompactionCount: () => compactionCount,
  };

  const removeSourceReplyTerminalHook = installToolAuthoredSourceReplyTerminalHook({
    agent: params.session.agent,
    sourceReplyCapableToolNames: params.sourceReplyCapableToolNames,
    idempotencyScope: params.runId,
    onSourceReplies: (payloads) => {
      state.messagingToolSourceReplyPayloads.push(...payloads);
    },
  });
  const interruptApprovalDelivery = (scope: "input" | "attempt" = "attempt") => {
    if (state.approvalCutoff) {
      if (scope === "attempt") {
        state.approvalCutoff.scope = "attempt";
      }
      return undefined;
    }
    const delivery = state.approvalDelivery;
    state.approvalCutoff = {
      scope,
      pendingPrompt: state.deterministicApprovalPromptPending || (delivery?.prompts ?? 0) > 0,
    };
    state.approvalDeliveryUnconfirmed ||= delivery !== undefined;
    state.unreportedApprovalDelivery ||= delivery !== undefined;
    state.approvalDelivery = undefined;
    state.deterministicApprovalPromptPending = false;
    delivery?.settled.resolve();
    return delivery ? (state.pendingEventChain ?? undefined) : undefined;
  };

  const watchTerminalApproval = (settled: Promise<void>) => {
    void joinWithRunLivenessDeadline({
      joinWork: () => settled,
      runAbortSignal: params.runAbortSignal,
      onTimeout: () => {
        if (state.approvalDelivery?.settled.promise === settled) {
          void interruptApprovalDelivery("input");
        }
      },
    });
  };
  const handleEvent = createEmbeddedAgentSessionEventHandler(ctx);
  const sessionUnsubscribe = params.session.subscribe((event) => {
    if (
      event.type !== "agent_end" ||
      !params.onToolResult ||
      params.runAbortSignal?.aborted ||
      (!state.pendingEventChain && !state.approvalDelivery)
    ) {
      return handleEvent(event);
    }
    state.watchTerminalApproval = watchTerminalApproval;
    if (state.approvalDelivery) {
      watchTerminalApproval(state.approvalDelivery.settled.promise);
    }
    return Promise.resolve(handleEvent(event)).finally(() => {
      state.watchTerminalApproval = undefined;
    });
  });
  setSessionModelUsageSink(params.session.sessionManager, recordAuxiliaryUsage);

  const getLastToolError = (): ToolErrorSummary | undefined => {
    const error = state.lastToolError;
    if (
      state.approvalDeliveryUnconfirmed ||
      (state.unsubscribed && state.unreportedApprovalDelivery)
    ) {
      return error
        ? { ...error, approvalDeliveryUnconfirmed: true }
        : { ...UNCONFIRMED_APPROVAL_DELIVERY };
    }
    return error ? { ...error } : undefined;
  };

  const unsubscribe = () => {
    if (state.unsubscribed) {
      return;
    }
    state.unsubscribed = true;
    state.watchTerminalApproval = undefined;
    void interruptApprovalDelivery();
    removeSourceReplyTerminalHook();
    clearAssistantStream();
    cleanupRunToolStartData(params.runId);
    state.liveEditDiffStateById.clear();
    if (compactionRetry) {
      const { reject } = compactionRetry;
      compactionRetry = undefined;
      reject(createAbortError("Unsubscribed during compaction"));
    }
    if (params.session.isCompacting) {
      try {
        params.session.abortCompaction();
      } catch (err) {
        log.warn(`unsubscribe: compaction abort failed runId=${params.runId} err=${String(err)}`);
      }
    }
    setSessionModelUsageSink(params.session.sessionManager, null);
    sessionUnsubscribe();
  };

  return {
    assistantTexts,
    answerSegments: state.answerSegments,
    getCurrentAttemptAssistant,
    getKeptAnswer: () => state.keptAnswer,
    hasSuccessfulModelResponse,
    getLastAssistantMessageStartIndex: () => state.assistantMessageStartIndex,
    getLastAssistantTextMessageIndex: () =>
      state.lastAssistantTextMessageIndex >= 0 ? state.lastAssistantTextMessageIndex : undefined,
    toolMetas,
    getAcceptedSessionSpawns: () => state.acceptedSessionSpawns.slice(),
    getLatestMcpAppChannelView: () =>
      state.latestMcpAppChannelView ? { ...state.latestMcpAppChannelView } : undefined,
    getLatestMcpConnectAction: () =>
      state.latestMcpConnectAction ? { ...state.latestMcpConnectAction } : undefined,
    runToolLifecycle: createEmbeddedToolLifecycleRunner(ctx),
    unsubscribe,
    setTerminalLifecycleMeta: state.setTerminalLifecycleMeta.bind(state),
    isCompacting: () => state.compactionInFlight || state.pendingCompactionRetry > 0,
    isCompactionInFlight: () => state.compactionInFlight,
    getMessagingToolSentTexts: () => messagingToolSentTexts.slice(),
    getMessagingToolSentMediaUrls: () => messagingToolSentMediaUrls.slice(),
    getMessagingToolSentTargets: () => messagingToolSentTargets.slice(),
    getMessagingToolSourceReplyPayloads: () => messagingToolSourceReplyPayloads.slice(),
    getSourceReplyDelivered: () => state.sourceReplyDelivered,
    getSourceReplyDeliveryState: () => state.sourceReplyDeliveryState,
    getPendingToolMediaReply: () => readPendingToolMediaReply(state),
    getToolAutoDeliveryMediaUrls: () => [...state.toolAutoDeliveryMediaUrls],
    hasToolMediaBlockReply: () => state.hasToolMediaBlockReply,
    getVisibleBlockReplyCount: () => state.visibleBlockReplyCount,
    getSuccessfulCronAdds: () => state.successfulCronAdds,
    getReplayState: () => ({ ...state.replayState }),
    didSendViaMessagingTool,
    didSendDeterministicApprovalPrompt: () => state.deterministicApprovalPromptSent,
    getLastToolError,
    getUsageTotals,
    getLastAssistantUsage,
    getCompactionCount: () => compactionCount,
    getLastCompactionTokensAfter: () => state.lastCompactionTokensAfter,
    getAssistantTurnCount: () => state.assistantTurnCount,
    waitForPendingEvents: replyDelivery.waitForPendingEvents,
    ...(params.onToolResult && { interruptApprovalDelivery }),
    flushPartialAssistantText,
    getItemLifecycle: () => ({
      startedCount: state.itemStartedCount,
      completedCount: state.itemCompletedCount,
      activeCount: state.itemActiveIds.size,
    }),
    waitForCompactionRetry: () => {
      if (state.unsubscribed) {
        return Promise.reject(createAbortError("Unsubscribed during compaction wait"));
      }
      if (state.compactionInFlight || state.pendingCompactionRetry > 0) {
        ensureCompactionPromise();
        return compactionRetry?.promise ?? Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        queueMicrotask(() => {
          if (state.unsubscribed) {
            reject(createAbortError("Unsubscribed during compaction wait"));
            return;
          }
          if (state.compactionInFlight || state.pendingCompactionRetry > 0) {
            ensureCompactionPromise();
            void (compactionRetry?.promise ?? Promise.resolve()).then(resolve, reject);
          } else {
            resolve();
          }
        });
      });
    },
  };
}
