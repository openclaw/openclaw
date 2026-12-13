import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { scanReasoningTags } from "../../packages/markdown-core/src/reasoning-tags.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import type { AssistantMessage } from "../llm/types.js";
import {
  parseAssistantTextSignature,
  readAssistantTextBlocksForPhase,
  resolveAssistantMessagePhase,
} from "../shared/chat-message-content.js";
import {
  hasUnsettledPlainTextToolCall,
  toolCallXmlTextFilter,
} from "../shared/text/assistant-visible-text.js";
import { downgradedToolCallTextFilter } from "../shared/text/downgraded-tool-call-text.js";
import { findNativeToolMarkerTextBlocks } from "../shared/text/native-tool-marker.js";
import {
  createTextProjection,
  trimTextFilter,
  type TextProjection,
} from "../shared/text/text-projection.js";
import { resolveCurrentSourceMessagingToolPartial } from "./embedded-agent-helpers/messaging-dedupe.js";
import { updateLiveEditDiffProgress } from "./embedded-agent-live-edit-diff.js";
import { runBestEffortCallback } from "./embedded-agent-subscribe.callback.js";
import { recordPendingAssistantReplyDirectives } from "./embedded-agent-subscribe.handlers.messages.replies.js";
import {
  extractAssistantStreamSnapshot,
  reconcileBlockReplySnapshot,
} from "./embedded-agent-subscribe.handlers.messages.snapshot.js";
import {
  emitAssistantCommentaryStreamData,
  emitAssistantMessageStart,
  emitPersistentReasoning,
  emitReasoningEnd,
  shouldSuppressSourceReplyOutput,
  isResponsesApiAssistantMessage,
  isSubscribeTranscriptOnlyOpenClawAssistantMessage,
  openReasoningStream,
  resolveAssistantStreamBlockIndex,
  resolveAssistantStreamContentIndex,
  resolveAssistantStreamItemId,
  resolveAssistantTextChunk,
  createStreamingReplyResolver,
  scopeAssistantMessageToStreamBlock,
  shouldSuppressDeterministicApprovalOutput,
} from "./embedded-agent-subscribe.handlers.messages.stream.js";
import type {
  EmbeddedAgentSubscribeContext,
  EmbeddedAgentSubscribeState,
} from "./embedded-agent-subscribe.handlers.types.js";
import { appendRawStream } from "./embedded-agent-subscribe.raw-stream.js";
import {
  createAssistantCommentaryProjection,
  createAssistantStreamBlockState,
  createAssistantVisibleStreamText,
  createThinkingTagStreamState,
  extractAssistantCommentaryText,
  extractAssistantThinking,
  extractAssistantVisibleText,
  extractThinkingFromTaggedStream,
} from "./embedded-agent-utils.js";
import type { AgentEvent } from "./runtime/index.js";

export function handleMessageUpdate(
  ctx: EmbeddedAgentSubscribeContext,
  evt: Extract<AgentEvent, { type: "message_update" }>,
): Promise<void> | undefined {
  const msg = evt.message;
  if (msg?.role !== "assistant" || isSubscribeTranscriptOnlyOpenClawAssistantMessage(msg)) {
    return undefined;
  }

  ctx.noteLastAssistant(msg);
  const assistantRecord = asOptionalObjectRecord(evt.assistantMessageEvent);
  const evtType = typeof assistantRecord?.type === "string" ? assistantRecord.type : "";
  if (evtType !== "text_delta") {
    ctx.flushAssistantStream();
  }
  const liveEditDiff = updateLiveEditDiffProgress(ctx.state.liveEditDiffStateById, assistantRecord);
  if (liveEditDiff) {
    const data = { phase: "input_delta", ...liveEditDiff };
    emitAgentEvent({ runId: ctx.params.runId, stream: "tool", data });
    runBestEffortCallback({
      label: "live edit diff agent event",
      log: ctx.log,
      callback: () => ctx.params.onAgentEvent?.({ stream: "tool", data }),
    });
  }
  const eventAssistantMessage =
    assistantRecord?.partial && typeof assistantRecord.partial === "object"
      ? (assistantRecord.partial as AssistantMessage)
      : msg;
  const isResponsesTextEvent =
    isResponsesApiAssistantMessage(eventAssistantMessage) &&
    (evtType === "text_start" || evtType === "text_delta" || evtType === "text_end");
  const recordRawStream = (
    event: "assistant_text_stream" | "assistant_thinking_stream",
    eventType: string,
    delta: string,
    content: string,
  ) =>
    appendRawStream(
      () => ({
        ts: Date.now(),
        event,
        runId: ctx.params.runId,
        sessionId: (ctx.params.session as { id?: string }).id,
        evtType: eventType,
        delta,
        content,
      }),
      ctx.params.sessionKey,
    );
  if (resolveAssistantMessagePhase(msg) === "commentary" && !isResponsesTextEvent) {
    // Even hidden commentary closes the preceding visible-text scope.
    ctx.flushAssistantStream();
    const index = resolveAssistantStreamContentIndex(assistantRecord?.contentIndex);
    const pending = ctx.state.commentaryAppend;
    ctx.state.commentaryAppend =
      evtType === "text_delta" &&
      assistantRecord?.partial === undefined &&
      typeof assistantRecord?.delta === "string" &&
      index !== undefined &&
      (pending === undefined || pending?.index === index)
        ? { index, delta: (pending?.delta ?? "") + assistantRecord.delta }
        : null;
    if (evtType === "text_delta" && Date.now() < (ctx.state.nextCommentaryAt ?? 0)) {
      return undefined;
    }
    const append = ctx.state.commentaryAppend;
    ctx.state.commentaryAppend = undefined;
    emitAssistantCommentaryStreamData(ctx, msg, false, append ?? undefined, (text) => {
      ctx.state.nextCommentaryAt = Date.now() + 75;
      recordRawStream("assistant_text_stream", "commentary_update", "", text);
    });
    return undefined;
  }
  if (!isResponsesTextEvent) {
    ctx.state.commentaryStreams = undefined;
  }
  ctx.state.commentaryAppend = undefined;
  const suppressDeterministicApprovalOutput = shouldSuppressDeterministicApprovalOutput(ctx.state);
  const suppressSourceReplyOutput = shouldSuppressSourceReplyOutput(ctx);

  if (evtType === "thinking_start" || evtType === "thinking_delta" || evtType === "thinking_end") {
    if (
      !suppressSourceReplyOutput &&
      (evtType === "thinking_start" || evtType === "thinking_delta")
    ) {
      openReasoningStream(ctx);
    }
    const thinkingDelta = typeof assistantRecord?.delta === "string" ? assistantRecord.delta : "";
    const thinkingContent =
      typeof assistantRecord?.content === "string" ? assistantRecord.content : "";
    recordRawStream("assistant_thinking_stream", evtType, thinkingDelta, thinkingContent);
    // Emit-always: emitReasoningStream always reaches the bus/archive; the
    // streamReasoning rendering hook and message_tool_only source suppression
    // are gated downstream (dispatch wrapProgressCallback), so emission
    // here stays unconditional.
    ctx.emitReasoningStream(
      Array.isArray(msg.content) ? msg.content : [],
      thinkingContent || thinkingDelta,
    );
    if (evtType === "thinking_end" && !suppressSourceReplyOutput) {
      // Mirror the open gate above: when confirmed source delivery has made the
      // reasoning lane private, do not force-open it just to close it — that
      // would fire the lane's end hook (onReasoningEnd) for a lane that never
      // rendered, leaking the boundary signal.
      if (!ctx.state.reasoningStreamOpen) {
        openReasoningStream(ctx);
      }
      emitReasoningEnd(ctx);
      if (ctx.state.includeReasoning && ctx.state.blockReplyBreak === "text_end") {
        // Waiting for message_end lets text_end answer blocks overtake completed reasoning.
        emitPersistentReasoning(ctx, extractAssistantThinking(msg) || thinkingContent);
      }
    }
    return undefined;
  }

  if (evtType !== "text_delta" && evtType !== "text_start" && evtType !== "text_end") {
    return undefined;
  }

  const delta = typeof assistantRecord?.delta === "string" ? assistantRecord.delta : "";
  const content = typeof assistantRecord?.content === "string" ? assistantRecord.content : "";

  recordRawStream("assistant_text_stream", evtType, delta, content);

  const partialAssistant = eventAssistantMessage;
  const priorBlockText = ctx.state.streamBlockText;
  const priorBlockFinal = ctx.state.streamBlockFinal;
  const priorBlockIndex = ctx.state.lastAssistantStreamContentIndex;
  const streamContentIndex = resolveAssistantStreamContentIndex(assistantRecord?.contentIndex);
  if (
    isResponsesTextEvent &&
    priorBlockIndex !== undefined &&
    streamContentIndex !== undefined &&
    streamContentIndex < priorBlockIndex
  ) {
    // Terminal annotations can correct an already delivered item. Keep the active reply
    // scope: message_end publishes the corrected snapshot without replaying old prose.
    return undefined;
  }
  const streamItemId = resolveAssistantStreamItemId({
    contentIndex: streamContentIndex,
    message: partialAssistant,
  });
  const blockSourceIndex =
    resolveAssistantStreamBlockIndex(partialAssistant, streamContentIndex, streamItemId) ??
    streamContentIndex;
  const priorSourceIndex =
    resolveAssistantStreamBlockIndex(
      partialAssistant,
      priorBlockIndex,
      ctx.state.lastAssistantStreamItemId,
    ) ?? priorBlockIndex;
  const streamAssistant = scopeAssistantMessageToStreamBlock(
    partialAssistant,
    streamContentIndex,
    streamItemId,
  );
  const deliveryPhase = resolveAssistantMessagePhase(streamAssistant);
  const isPhasePendingResponsesTextItem =
    evtType !== "text_end" &&
    !deliveryPhase &&
    Boolean(streamItemId) &&
    isResponsesApiAssistantMessage(partialAssistant);
  const hasResponsesContentIndex =
    streamContentIndex !== undefined && isResponsesApiAssistantMessage(partialAssistant);
  let streamItemChanged = false;
  let deliveryItemId = streamItemId;
  if (
    (deliveryPhase || isPhasePendingResponsesTextItem || hasResponsesContentIndex) &&
    (streamContentIndex !== undefined || streamItemId)
  ) {
    const previousStreamContentIndex = ctx.state.lastAssistantStreamContentIndex;
    const previousStreamItemId = ctx.state.lastAssistantStreamItemId;
    const contentIndexChanged =
      previousStreamContentIndex !== undefined &&
      streamContentIndex !== undefined &&
      previousStreamContentIndex !== streamContentIndex;
    const itemIdChangedWithoutIndexes =
      (previousStreamContentIndex === undefined || streamContentIndex === undefined) &&
      Boolean(previousStreamItemId && streamItemId && previousStreamItemId !== streamItemId);
    if (contentIndexChanged || itemIdChangedWithoutIndexes) {
      streamItemChanged = true;
      void ctx.flushBlockReplyBuffer({ assistantMessageIndex: ctx.state.assistantMessageIndex });
      ctx.resetAssistantMessageState(ctx.state.assistantTexts.length);
      ctx.state.blockReplyScopeStart = {
        contentIndex: streamContentIndex ?? blockSourceIndex ?? 0,
        itemId: streamItemId,
      };
      emitAssistantMessageStart(ctx);
    } else if (
      previousStreamContentIndex !== undefined &&
      streamContentIndex === previousStreamContentIndex &&
      previousStreamItemId
    ) {
      // Snapshot-extension items can rotate provider ids while retaining one logical block.
      // Keep the original live key so downstream commentary accumulators do not split it.
      deliveryItemId = previousStreamItemId;
    }
    ctx.state.lastAssistantStreamItemId = deliveryItemId;
  }
  if (streamContentIndex !== undefined) {
    if (streamContentIndex !== ctx.state.lastAssistantStreamContentIndex) {
      ctx.flushAssistantStream();
      ctx.state.streamBlockText = "";
      ctx.state.streamBlockFinal = false;
    }
    ctx.state.lastAssistantStreamContentIndex = streamContentIndex;
  }
  let chunk = resolveAssistantTextChunk({
    evtType,
    delta,
    content,
    accumulatedText: ctx.state.streamBlockText,
  });
  ctx.state.streamBlockText += chunk;
  ctx.state.streamBlockFinal = evtType === "text_end";
  // Responses text_start snapshots may already contain text replayed by the first delta.
  // Keep starts lifecycle-only so commentary and final-answer lanes consume each byte once.
  if (evtType === "text_start" && isResponsesApiAssistantMessage(partialAssistant)) {
    return undefined;
  }
  if (deliveryPhase === "commentary") {
    if (ctx.state.assistantStream?.projection) {
      ctx.state.assistantStream.projection = undefined;
    }
    const isResponsesCommentary = isResponsesApiAssistantMessage(partialAssistant);
    const hadResponsesCommentaryText = isResponsesCommentary && Boolean(ctx.state.deltaBuffer);
    const hasCompletedText = evtType === "text_end" && typeof assistantRecord?.content === "string";
    if (isResponsesCommentary && (chunk || hasCompletedText)) {
      ctx.state.deltaBufferIsCommentary = true;
      if (hasCompletedText) {
        // Responses can replace earlier deltas when the item completes.
        ctx.state.streamBlockText = content;
        ctx.state.deltaBuffer = content;
      } else {
        ctx.state.deltaBuffer += chunk;
        ctx.state.commentaryDelta = (ctx.state.commentaryDelta ?? "") + chunk;
      }
    }
    if (evtType === "text_delta" && Date.now() < (ctx.state.nextCommentaryAt ?? 0)) {
      return undefined;
    }
    ctx.state.nextCommentaryAt = Date.now() + 75;
    const commentaryText = isResponsesCommentary
      ? ctx.state.deltaBuffer
      : readAssistantTextBlocksForPhase(streamAssistant, "commentary")
          .map((block) => block.text)
          .join("");
    const previousCommentaryText = ctx.getPartialReplySourceText();
    const preparedDelta = ctx.consumePartialReplyDirectiveSnapshot(commentaryText, {
      final: evtType === "text_end",
      append: isResponsesCommentary ? ctx.state.commentaryDelta : undefined,
    });
    ctx.state.commentaryDelta = undefined;
    const preparedCommentarySource = ctx.getPartialReplySourceText();
    let preparedCommentaryText: string;
    if (
      Array.isArray(streamAssistant.content) &&
      streamAssistant.content.length === 1 &&
      streamAssistant.content[0]?.type === "text" &&
      parseAssistantTextSignature(streamAssistant.content[0])?.phase !== "final_answer" &&
      streamAssistant.stopReason !== "error"
    ) {
      const previousProjection = ctx.state.commentaryTextProjection;
      const projection = (ctx.state.commentaryTextProjection ??=
        createAssistantCommentaryProjection());
      if (preparedDelta !== null && previousProjection) {
        projection.append(preparedDelta, preparedCommentarySource);
      } else if (projection.source !== preparedCommentarySource) {
        projection.replace(preparedCommentarySource);
      }
      preparedCommentaryText = projection.text;
    } else {
      ctx.state.commentaryTextProjection = undefined;
      preparedCommentaryText = extractAssistantCommentaryText(streamAssistant, (_text, final) =>
        final ? preparedCommentarySource : "",
      );
    }
    if (
      (preparedCommentaryText || previousCommentaryText) &&
      (chunk || !hadResponsesCommentaryText || evtType === "text_end")
    ) {
      ctx.emitAssistantStreamData(
        {
          text: preparedCommentaryText,
          delta: "",
          replace: true,
          phase: "commentary",
          itemId: deliveryItemId,
        },
        { finalMessage: evtType === "text_end" },
      );
    }
    return undefined;
  }
  ctx.state.commentaryTextProjection = undefined;
  ctx.state.commentaryDelta = undefined;
  if (isPhasePendingResponsesTextItem) {
    return undefined;
  }
  // Subagents have no live consumer; their final result is delivered from
  // message_end. Keep accumulating deltaBuffer, but skip per-chunk visible-text
  // parsing so long parallel subagent streams do not monopolize the event loop.
  const skipLiveStream = ctx.params.suppressLiveStreamOutput === true;
  const shouldUsePhaseAwareBlockReply = Boolean(deliveryPhase);
  const reprojectBlockReply =
    shouldUsePhaseAwareBlockReply &&
    !ctx.params.enforceFinalTag &&
    ctx.state.assistantStream?.projection?.kind !== "final" &&
    ctx.blockChunker.consumedLength === 0;
  const finalText = evtType === "text_end";

  if (chunk) {
    ctx.state.deltaBuffer += chunk;
    ctx.state.deltaBufferIsCommentary = false;
  }

  if (skipLiveStream) {
    return undefined;
  }

  // Handle partial <think> tags: stream whatever reasoning is visible so far.
  // Emit-always: emitReasoningStream reaches the bus/archive; rendering +
  // message_tool_only suppression are gated downstream.
  ctx.emitReasoningStream(
    extractThinkingFromTaggedStream(ctx.state.deltaBuffer, ctx.state.thinkingTagStream, chunk),
  );
  const wasThinking = ctx.state.partialBlockState.reasoningDepth > 0;
  let visibleDelta = "";
  let textIsAppend = false;
  let appendDelta: string | null = null;
  let previousText = ctx.state.assistantStream?.raw ?? "";
  // A text_start partial may already contain text that the following text_delta replays.
  // Use starts only for lifecycle boundaries; consume their text from delta/end events.
  const shouldReadPartialText =
    streamItemChanged ||
    (evtType === "text_end" && assistantRecord?.partial !== undefined) ||
    (shouldUsePhaseAwareBlockReply && (evtType === "text_end" || !chunk));
  const isTerminalSnapshot = evtType === "text_end" && shouldReadPartialText;
  let selectedAssistant =
    shouldUsePhaseAwareBlockReply || isResponsesTextEvent ? streamAssistant : partialAssistant;
  // Capture the following native call before the text checkpoint drops later blocks.
  const nativeToolMarkerBlocks = isTerminalSnapshot
    ? findNativeToolMarkerTextBlocks(selectedAssistant)
    : undefined;
  if (
    isTerminalSnapshot &&
    selectedAssistant === partialAssistant &&
    streamContentIndex !== undefined &&
    Array.isArray(partialAssistant.content) &&
    streamContentIndex + 1 < partialAssistant.content.length
  ) {
    // Queued provider events can share a mutable partial already containing
    // later blocks. This checkpoint owns only the prefix through its index.
    selectedAssistant = {
      ...partialAssistant,
      content: partialAssistant.content.slice(0, streamContentIndex + 1),
    };
  }
  const snapshot = shouldReadPartialText
    ? extractAssistantStreamSnapshot(ctx, selectedAssistant, {
        final: finalText,
        nativeToolMarkerBlocks,
      })
    : undefined;
  const previousPreparedSource = ctx.getPartialReplySourceText();
  if (snapshot) {
    ctx.resetPartialReplyDirectives();
  }
  const parsedStreamDirectives = ctx.consumePartialReplyDirectives(snapshot?.rawText ?? chunk, {
    final: finalText,
  });
  const preparedSource = ctx.getPartialReplySourceText();
  // The protocol can hold or release a split prefix inside a final envelope.
  chunk = snapshot
    ? preparedSource
    : (ctx.getPartialReplySourceAppend() ?? preparedSource.slice(previousPreparedSource.length));
  let next = shouldReadPartialText
    ? (snapshot?.text ?? extractAssistantVisibleText(selectedAssistant)).trimEnd()
    : undefined;
  if (snapshot) {
    ctx.state.deltaBuffer = snapshot.rawText;
    ctx.state.thinkingTagStream = createThinkingTagStreamState();
    ctx.state.partialBlockState = snapshot.state;
  }
  // Empty intermediate snapshots carry no new text; an end snapshot can retract it.
  if (!next && evtType !== "text_end") {
    next = undefined;
  }
  const hasSnapshotText = next !== undefined;
  let nextRawStreamText = next ?? "";
  let projection: NonNullable<EmbeddedAgentSubscribeState["assistantStream"]>["projection"];
  let blockProjected: TextProjection | undefined;
  let rawDirectiveDelta: string | undefined;
  if (next === undefined && deliveryPhase === "final_answer" && (reprojectBlockReply || chunk)) {
    // A late phase can reveal inline examples; retain already scoped snapshots above.
    visibleDelta = reprojectBlockReply
      ? preparedSource
      : ctx.params.enforceFinalTag
        ? ctx.stripBlockTags(chunk, ctx.state.partialBlockState, { final: finalText })
        : chunk;
    next = visibleDelta;
    textIsAppend = true;
  } else if (next === undefined && deliveryPhase !== "final_answer") {
    const pendingTagFragment = ctx.state.partialBlockState.pendingTagFragment;
    const reasoningTags = scanReasoningTags(chunk, false);
    const shouldRecomputeFullStream =
      Boolean(pendingTagFragment) ||
      reasoningTags.tags.length > 0 ||
      reasoningTags.pendingStart !== undefined;
    if (shouldRecomputeFullStream) {
      const recomputeState = createAssistantStreamBlockState();
      const recomputedRawText = ctx.stripBlockTags(preparedSource, recomputeState, {
        final: finalText,
      });
      const isFullStreamReplacement = !recomputedRawText.startsWith(previousText);
      textIsAppend = !isFullStreamReplacement;
      next = recomputedRawText;
      visibleDelta = isFullStreamReplacement
        ? recomputedRawText
        : recomputedRawText.slice(previousText.length);
      nextRawStreamText = recomputedRawText;
      ctx.state.partialBlockState = recomputeState;
    } else {
      visibleDelta =
        chunk || evtType === "text_end"
          ? ctx.stripBlockTags(chunk, ctx.state.partialBlockState, {
              final: finalText,
            })
          : "";
      if (ctx.state.partialBlockState.pendingTagFragment) {
        visibleDelta = "";
        next = ctx.state.assistantStream?.text ?? "";
        nextRawStreamText = ctx.state.assistantStream?.raw ?? "";
      } else {
        next = visibleDelta;
        textIsAppend = true;
      }
    }
  } else if (!isTerminalSnapshot && next !== undefined && (chunk || evtType === "text_end")) {
    visibleDelta = ctx.stripBlockTags(chunk, ctx.state.partialBlockState, {
      final: finalText,
    });
  }
  if (next !== undefined) {
    // A prior projection can hold bytes that this append must restore through a snapshot.
    const unchangedBlockAppend =
      textIsAppend &&
      visibleDelta === chunk &&
      ctx.state.assistantStream?.projection?.projector.matchesTrimmedSource !== false;
    if (!hasSnapshotText) {
      const kind =
        deliveryPhase !== "final_answer"
          ? "raw"
          : ctx.params.enforceFinalTag
            ? "delivery"
            : "final";
      const previousStream = reprojectBlockReply ? undefined : ctx.state.assistantStream;
      projection = previousStream?.projection;
      const continuingProjection = projection?.kind === kind;
      if (!projection || projection.kind !== kind) {
        projection = {
          kind,
          resolveReply: createStreamingReplyResolver(),
          projector:
            kind === "raw"
              ? createTextProjection([
                  downgradedToolCallTextFilter(),
                  toolCallXmlTextFilter({ stripFunctionCallsXmlPayloads: true }, true),
                  trimTextFilter("both", { preserveCodeIndentation: true }),
                ])
              : createAssistantVisibleStreamText(kind === "final" ? "final_answer" : undefined),
        };
        projection.projector.replace(previousStream?.raw ?? "");
      }
      previousText = projection.projector.text;
      rawDirectiveDelta = continuingProjection && textIsAppend ? visibleDelta : undefined;
      const projected = textIsAppend
        ? projection.projector.append(
            visibleDelta,
            unchangedBlockAppend && projection.projector.source === previousPreparedSource
              ? preparedSource
              : undefined,
          )
        : projection.projector.replace(nextRawStreamText);
      nextRawStreamText = projection.projector.source;
      blockProjected = textIsAppend
        ? projection.blockProjector?.append(visibleDelta, nextRawStreamText)
        : projection.blockProjector?.replace(nextRawStreamText);
      next = projected.text;
      appendDelta = projected.delta;
      // Generic directives retain their raw chunk coordinates: restored trim whitespace
      // could otherwise make an inline tag look like an indented code block.
      if (kind !== "raw" || !projection.projector.matchesTrimmedSource) {
        visibleDelta = projected.delta ?? (previousText.startsWith(next) ? "" : next);
      }
    }
    if (!suppressSourceReplyOutput) {
      if (!wasThinking && ctx.state.partialBlockState.reasoningDepth > 0) {
        openReasoningStream(ctx);
      } else if (wasThinking && ctx.state.partialBlockState.reasoningDepth === 0) {
        emitReasoningEnd(ctx);
      }
    }
    const previousCleaned = ctx.state.assistantStream?.text ?? "";
    const {
      text: cleanedText,
      delta: replyDelta,
      replace,
      hasText,
      replyDirectives,
      audioDirectiveCount,
    } = (projection?.resolveReply ?? createStreamingReplyResolver())({
      evtType,
      next,
      previousText,
      previousCleaned,
      visibleDelta,
      appendDelta,
      parsedStreamDirectives,
      previousAudioDirectiveCount: ctx.state.lastAssistantAudioDirectiveCount,
      rawDirectiveSource: projection?.kind === "raw" ? nextRawStreamText : undefined,
      rawDirectiveDelta,
    });
    recordPendingAssistantReplyDirectives(ctx.state, replyDirectives, {
      previous: ctx.state.lastAssistantAudioDirectiveCount,
      current: audioDirectiveCount,
    });
    ctx.state.lastAssistantAudioDirectiveCount = audioDirectiveCount;
    const hasAudio = Boolean(replyDirectives?.audioAsVoice);

    const hasVisibleReply = hasText || hasAudio;
    const deltaText = hasVisibleReply ? replyDelta : "";
    let shouldEmit =
      (hasVisibleReply || replace) &&
      (replace ? cleanedText !== previousCleaned || hasAudio : Boolean(deltaText || hasAudio));

    const sameBlockAppend =
      evtType === "text_delta" &&
      !snapshot &&
      !reprojectBlockReply &&
      !replace &&
      !ctx.params.enforceFinalTag &&
      (priorBlockIndex === streamContentIndex ||
        (priorBlockIndex === undefined && !priorBlockText));
    const plainAppend =
      sameBlockAppend &&
      unchangedBlockAppend &&
      projection?.projector.matchesTrimmedSource &&
      (previousText.length > 0 || appendDelta === chunk) &&
      ((previousText === previousCleaned && next === cleanedText) ||
        (appendDelta !== null && replyDelta === appendDelta));
    // Block snapshots only serve the optional block-delivery consumer.
    if (ctx.params.onBlockReply && plainAppend) {
      if (projection) {
        projection.blockProjector = undefined;
        projection.blockSourceLength = undefined;
      }
      ctx.blockChunker.append(chunk);
    } else if (
      ctx.params.onBlockReply &&
      sameBlockAppend &&
      !streamItemChanged &&
      textIsAppend &&
      projection?.kind === "final" &&
      projection.blockSourceLength !== undefined &&
      ctx.blockChunker.sourceLength === projection.blockSourceLength &&
      previousText === previousCleaned &&
      next === cleanedText &&
      appendDelta !== null &&
      replyDelta === appendDelta &&
      blockProjected &&
      blockProjected.delta !== null
    ) {
      ctx.blockChunker.append(blockProjected.delta);
      projection.blockSourceLength = blockProjected.text.length;
    } else if (ctx.params.onBlockReply) {
      if (projection) {
        projection.blockSourceLength = undefined;
      }
      const previousBlock = extractAssistantStreamSnapshot(ctx, partialAssistant, {
        throughIndex: streamItemChanged ? blockSourceIndex : priorSourceIndex,
        observedText: streamItemChanged ? "" : priorBlockText,
        final: streamItemChanged ? false : priorBlockFinal,
      });
      const nextBlock = extractAssistantStreamSnapshot(ctx, partialAssistant, {
        throughIndex: blockSourceIndex,
        ...(snapshot ? {} : { observedText: ctx.state.streamBlockText }),
        final: finalText,
      });
      reconcileBlockReplySnapshot(ctx, previousBlock, nextBlock);
      if (projection?.kind === "final" && !projection.projector.matchesTrimmedSource) {
        if (!projection.blockProjector) {
          projection.blockProjector = createAssistantVisibleStreamText("final_answer", {
            preserveTrailingWhitespace: true,
          });
          projection.blockProjector.replace(nextRawStreamText);
        }
      }
      if (
        projection?.kind === "final" &&
        nextBlock.blockText === projection.blockProjector?.text &&
        ctx.blockChunker.sourceLength === nextBlock.blockText.length
      ) {
        projection.blockSourceLength = nextBlock.blockText.length;
      }
    }
    if (isTerminalSnapshot) {
      ctx.state.streamBlockText = content;
    }

    // Snapshot recovery discards incremental state; its scoped source seeds the next append.
    ctx.state.assistantStream = { raw: nextRawStreamText, text: cleanedText, projection };

    if (
      ctx.params.silentExpected ||
      suppressDeterministicApprovalOutput ||
      suppressSourceReplyOutput
    ) {
      shouldEmit = false;
    }

    if (shouldEmit) {
      const currentSourcePartial =
        ctx.params.sourceReplyDeliveryMode !== "message_tool_only"
          ? resolveCurrentSourceMessagingToolPartial(ctx.state, {
              evtType,
              text: cleanedText,
              visibleDelta,
            })
          : { hold: false, text: cleanedText };
      const releaseHeldSnapshot = currentSourcePartial.text !== cleanedText;
      ctx.emitAssistantStreamData(
        {
          text: currentSourcePartial.text,
          delta: releaseHeldSnapshot ? currentSourcePartial.text : deltaText,
          replace: releaseHeldSnapshot || replace || undefined,
          phase: deliveryPhase,
        },
        { emitPartialReply: !currentSourcePartial.hold },
      );
    }
  }

  if (
    ctx.params.silentExpected ||
    suppressDeterministicApprovalOutput ||
    suppressSourceReplyOutput ||
    ctx.state.blockReplyBreak !== "text_end"
  ) {
    return undefined;
  }
  if (ctx.params.onBlockReply && ctx.blockChunking) {
    // Delivered messages cannot retract mutable Markdown or tool-call prefixes. The
    // projection owns settlement after activation; the raw grammar covers short prefixes.
    const projector = projection?.projector;
    const unsettled =
      deliveryPhase === "final_answer" &&
      !finalText &&
      ((projector
        ? projector.settledLength < projector.text.length
        : ctx.state.blockReplyTextUnsettled) ||
        hasUnsettledPlainTextToolCall(ctx.blockChunker.bufferedText));
    ctx.state.blockReplyTextUnsettled = unsettled;
    if (!unsettled) {
      ctx.blockChunker.drain({ force: false, emit: ctx.emitBlockChunk });
    }
  }
  if (evtType === "text_end") {
    const assistantMessageIndex = ctx.state.assistantMessageIndex;
    const onFlushError = (err: unknown) => {
      ctx.log.debug(`text_end block reply flush failed: ${String(err)}`);
    };
    try {
      const pending = ctx.flushBlockReplyBuffer({ assistantMessageIndex, final: finalText });
      if (pending) {
        return pending.catch(onFlushError);
      }
    } catch (err) {
      onFlushError(err);
    }
  }
  return undefined;
}
