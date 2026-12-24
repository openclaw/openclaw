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
  extractThinkingFromTaggedStream,
} from "./embedded-agent-utils.js";
import type { AgentEvent } from "./runtime/index.js";

// Text outside this set cannot open or close a tag, fence, code span, directive, or tool markup,
// finish a Markdown attachment link or MEDIA: token, or change media parsing at a line boundary.
const BLOCK_MARKUP_RE = /[<>)[\]`~:\r]/;
// The block preparer holds back a line that may become a MEDIA: directive.
const MEDIA_LINE_START_RE = /\n\s*m/i;
const MEDIA_BLANK_LINE_START_RE = /^\s*m|\n\s*m/i;
const BLANK_RE = /^\s*$/;

function appendedEndsOnBlankLine(wasBlank: boolean, appended: string): boolean {
  const newline = appended.lastIndexOf("\n");
  return BLANK_RE.test(appended.slice(newline + 1)) && (newline >= 0 || wasBlank);
}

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
  const evtType = assistantRecord?.type;
  const textDelta = evtType === "text_delta";
  const finalText = evtType === "text_end";
  const isTextEvent = textDelta || finalText || evtType === "text_start";
  if (!textDelta) {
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
  const partialAssistant =
    assistantRecord?.partial && typeof assistantRecord.partial === "object"
      ? (assistantRecord.partial as AssistantMessage)
      : msg;
  const isResponsesTextEvent = isTextEvent && isResponsesApiAssistantMessage(partialAssistant);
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
  if (!isResponsesTextEvent && resolveAssistantMessagePhase(msg) === "commentary") {
    ctx.flushAssistantStream();
    const index = resolveAssistantStreamContentIndex(assistantRecord?.contentIndex);
    const pending = ctx.state.commentaryAppend;
    ctx.state.commentaryAppend =
      textDelta &&
      assistantRecord?.partial === undefined &&
      typeof assistantRecord?.delta === "string" &&
      index !== undefined &&
      (pending === undefined || pending?.index === index)
        ? { index, delta: (pending?.delta ?? "") + assistantRecord.delta }
        : null;
    if (textDelta && Date.now() < (ctx.state.nextCommentaryAt ?? 0)) {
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
  const suppressSourceReplyOutput = shouldSuppressSourceReplyOutput(ctx);
  const delta = typeof assistantRecord?.delta === "string" ? assistantRecord.delta : "";
  const content = typeof assistantRecord?.content === "string" ? assistantRecord.content : "";

  if (evtType === "thinking_start" || evtType === "thinking_delta" || evtType === "thinking_end") {
    if (!suppressSourceReplyOutput && evtType !== "thinking_end") {
      openReasoningStream(ctx);
    }
    recordRawStream("assistant_thinking_stream", evtType, delta, content);
    ctx.emitReasoningStream(Array.isArray(msg.content) ? msg.content : [], content || delta);
    if (evtType === "thinking_end" && !suppressSourceReplyOutput) {
      openReasoningStream(ctx);
      emitReasoningEnd(ctx);
      if (ctx.state.includeReasoning && ctx.state.blockReplyBreak === "text_end") {
        emitPersistentReasoning(ctx, extractAssistantThinking(msg) || content);
      }
    }
    return undefined;
  }

  if (!isTextEvent) {
    return undefined;
  }

  recordRawStream("assistant_text_stream", evtType, delta, content);

  const suppressReply =
    ctx.params.silentExpected ||
    shouldSuppressDeterministicApprovalOutput(ctx.state) ||
    suppressSourceReplyOutput;
  const priorBlockText = ctx.state.streamBlockText;
  const priorBlockFinal = ctx.state.streamBlockFinal;
  const priorBlockIndex = ctx.state.lastAssistantStreamContentIndex;
  const streamContentIndex = resolveAssistantStreamContentIndex(assistantRecord?.contentIndex);
  const pairedIndices = priorBlockIndex !== undefined && streamContentIndex !== undefined;
  if (isResponsesTextEvent && pairedIndices && streamContentIndex < priorBlockIndex) {
    return undefined;
  }
  const streamItemId = resolveAssistantStreamItemId({
    contentIndex: streamContentIndex,
    message: partialAssistant,
  });
  const blockSourceIndex =
    resolveAssistantStreamBlockIndex(partialAssistant, streamContentIndex, streamItemId) ??
    streamContentIndex;
  const previousStreamItemId = ctx.state.lastAssistantStreamItemId;
  const streamAssistant = scopeAssistantMessageToStreamBlock(
    partialAssistant,
    streamContentIndex,
    streamItemId,
  );
  const deliveryPhase = resolveAssistantMessagePhase(streamAssistant);
  const isPhasePendingResponsesTextItem =
    isResponsesTextEvent && !finalText && !deliveryPhase && Boolean(streamItemId);
  let streamItemChanged = false;
  let deliveryItemId = streamItemId;
  if (
    (deliveryPhase ||
      isPhasePendingResponsesTextItem ||
      (isResponsesTextEvent && streamContentIndex !== undefined)) &&
    (streamContentIndex !== undefined || streamItemId)
  ) {
    streamItemChanged = pairedIndices
      ? priorBlockIndex !== streamContentIndex
      : Boolean(previousStreamItemId && streamItemId && previousStreamItemId !== streamItemId);
    if (streamItemChanged) {
      void ctx.flushBlockReplyBuffer({ assistantMessageIndex: ctx.state.assistantMessageIndex });
      ctx.resetAssistantMessageState(ctx.state.assistantTexts.length);
      ctx.state.blockReplyScopeStart = {
        contentIndex: streamContentIndex ?? blockSourceIndex ?? 0,
        itemId: streamItemId,
      };
      emitAssistantMessageStart(ctx);
    } else if (pairedIndices && previousStreamItemId) {
      deliveryItemId = previousStreamItemId;
    }
    ctx.state.lastAssistantStreamItemId = deliveryItemId;
  }
  if (streamContentIndex !== undefined) {
    if (!streamItemChanged && streamContentIndex !== priorBlockIndex) {
      ctx.flushAssistantStream();
      ctx.state.streamBlockText = "";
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
  ctx.state.streamBlockFinal = finalText;
  if (evtType === "text_start" && isResponsesTextEvent) {
    return undefined;
  }
  if (deliveryPhase === "commentary") {
    if (ctx.state.assistantStream?.projection) {
      ctx.state.assistantStream.projection = undefined;
    }
    const isResponsesCommentary = isResponsesTextEvent;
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
    if (textDelta && Date.now() < (ctx.state.nextCommentaryAt ?? 0)) {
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
      final: finalText,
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
      (chunk || !hadResponsesCommentaryText || finalText)
    ) {
      ctx.emitAssistantStreamData(
        {
          text: preparedCommentaryText,
          delta: "",
          replace: true,
          phase: "commentary",
          itemId: deliveryItemId,
        },
        { finalMessage: finalText },
      );
    }
    return undefined;
  }
  ctx.state.commentaryTextProjection = undefined;
  ctx.state.commentaryDelta = undefined;
  if (isPhasePendingResponsesTextItem) {
    return undefined;
  }
  if (chunk) {
    ctx.state.deltaBuffer += chunk;
    ctx.state.deltaBufferIsCommentary = false;
  }

  if (ctx.params.suppressLiveStreamOutput === true) {
    return undefined;
  }

  const finalAnswer = deliveryPhase === "final_answer";
  const reprojectBlockReply =
    finalAnswer &&
    !ctx.params.enforceFinalTag &&
    ctx.state.assistantStream?.projection?.kind !== "final" &&
    ctx.blockChunker.consumedLength === 0;

  ctx.emitReasoningStream(
    extractThinkingFromTaggedStream(ctx.state.deltaBuffer, ctx.state.thinkingTagStream, chunk),
  );
  const wasThinking = ctx.state.partialBlockState.reasoningDepth > 0;
  const hadPendingBlockFragment = Boolean(
    ctx.state.partialBlockState.pendingTagFragment ||
    ctx.state.partialBlockState.pendingFenceFragment,
  );
  let visibleDelta = "";
  let textIsAppend = false;
  let appendDelta: string | null = null;
  let previousText = ctx.state.assistantStream?.raw ?? "";
  const shouldReadPartialText =
    streamItemChanged ||
    (finalText && assistantRecord?.partial !== undefined) ||
    (finalAnswer && (finalText || !chunk));
  const selectedAssistant =
    finalAnswer || isResponsesTextEvent ? streamAssistant : partialAssistant;
  const snapshot = shouldReadPartialText
    ? extractAssistantStreamSnapshot(ctx, selectedAssistant, {
        final: finalText,
        // A shared partial may already include later blocks. Clip it after identifying native calls.
        throughIndex:
          finalText && selectedAssistant === partialAssistant ? streamContentIndex : undefined,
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
  chunk = snapshot
    ? preparedSource
    : (ctx.getPartialReplySourceAppend() ?? preparedSource.slice(previousPreparedSource.length));
  let next = snapshot?.text.trimEnd();
  if (snapshot) {
    ctx.state.deltaBuffer = snapshot.rawText;
    ctx.state.thinkingTagStream = createThinkingTagStreamState();
    ctx.state.partialBlockState = snapshot.state;
  }
  if (!next && !finalText) {
    next = undefined;
  }
  const hasSnapshotText = next !== undefined;
  let nextRawStreamText = next ?? "";
  let projection: NonNullable<EmbeddedAgentSubscribeState["assistantStream"]>["projection"];
  let blockProjected: TextProjection | undefined;
  let rawDirectiveDelta: string | undefined;
  if (next === undefined && finalAnswer && (reprojectBlockReply || chunk)) {
    visibleDelta = reprojectBlockReply
      ? preparedSource
      : ctx.params.enforceFinalTag
        ? ctx.stripBlockTags(chunk, ctx.state.partialBlockState, { final: finalText })
        : chunk;
    next = visibleDelta;
    textIsAppend = true;
  } else if (next === undefined && !finalAnswer) {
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
      textIsAppend = recomputedRawText.startsWith(previousText);
      next = recomputedRawText;
      visibleDelta = textIsAppend ? next.slice(previousText.length) : next;
      nextRawStreamText = next;
      ctx.state.partialBlockState = recomputeState;
    } else {
      visibleDelta =
        chunk || finalText
          ? ctx.stripBlockTags(chunk, ctx.state.partialBlockState, { final: finalText })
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
  } else if (!finalText && chunk) {
    visibleDelta = ctx.stripBlockTags(chunk, ctx.state.partialBlockState, { final: false });
  }
  if (next !== undefined) {
    const unchangedBlockAppend =
      visibleDelta === chunk &&
      ctx.state.assistantStream?.projection?.projector.matchesTrimmedSource !== false;
    if (!hasSnapshotText) {
      const kind = !finalAnswer ? "raw" : ctx.params.enforceFinalTag ? "delivery" : "final";
      const previousStream = reprojectBlockReply ? undefined : ctx.state.assistantStream;
      projection = previousStream?.projection;
      if (projection?.kind === kind) {
        rawDirectiveDelta = textIsAppend ? visibleDelta : undefined;
      } else {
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

    const shouldEmit =
      hasAudio || (replace ? cleanedText !== previousCleaned : hasText && Boolean(replyDelta));

    let blockVerbatim: { endsOnBlankLine: boolean } | undefined;
    if (ctx.params.onBlockReply) {
      // Tagged block text is the tag-stripped source. When the previous frame was verbatim, a delta
      // that passed the tag stripper unchanged and holds no markup extends it by exactly itself.
      // Everything else, including each tag, fence, directive, and block boundary, reconciles.
      const partialBlockState = ctx.state.partialBlockState;
      const verbatimBlock = ctx.state.assistantStream?.blockVerbatim;
      const taggedVerbatimAppend =
        ctx.params.enforceFinalTag === true &&
        verbatimBlock !== undefined &&
        !hadPendingBlockFragment &&
        partialBlockState.final &&
        partialBlockState.reasoningDepth === 0 &&
        !partialBlockState.pendingTagFragment &&
        !partialBlockState.pendingFenceFragment &&
        !BLOCK_MARKUP_RE.test(chunk) &&
        !(verbatimBlock.endsOnBlankLine ? MEDIA_BLANK_LINE_START_RE : MEDIA_LINE_START_RE).test(
          chunk,
        );
      const sameBlockAppend =
        textDelta &&
        textIsAppend &&
        !snapshot &&
        !reprojectBlockReply &&
        !replace &&
        (!ctx.params.enforceFinalTag || taggedVerbatimAppend) &&
        (priorBlockIndex === streamContentIndex ||
          (priorBlockIndex === undefined && !priorBlockText));
      const unchangedText = previousText === previousCleaned && next === cleanedText;
      const unchangedDelta = appendDelta !== null && replyDelta === appendDelta;
      if (
        sameBlockAppend &&
        unchangedBlockAppend &&
        projection?.projector.matchesTrimmedSource &&
        (previousText.length > 0 || appendDelta === chunk) &&
        (unchangedText || unchangedDelta)
      ) {
        projection.blockProjector = undefined;
        projection.blockSourceLength = undefined;
        ctx.blockChunker.append(chunk);
        if (taggedVerbatimAppend && verbatimBlock) {
          blockVerbatim = {
            endsOnBlankLine: appendedEndsOnBlankLine(verbatimBlock.endsOnBlankLine, chunk),
          };
        }
      } else if (
        sameBlockAppend &&
        unchangedText &&
        unchangedDelta &&
        projection?.kind === "final" &&
        projection.blockSourceLength !== undefined &&
        ctx.blockChunker.sourceLength === projection.blockSourceLength &&
        blockProjected &&
        blockProjected.delta !== null
      ) {
        ctx.blockChunker.append(blockProjected.delta);
        projection.blockSourceLength = blockProjected.text.length;
      } else {
        if (projection) {
          projection.blockSourceLength = undefined;
        }
        const priorSourceIndex = streamItemChanged
          ? blockSourceIndex
          : (resolveAssistantStreamBlockIndex(
              partialAssistant,
              priorBlockIndex,
              previousStreamItemId,
            ) ?? priorBlockIndex);
        const previousBlock = extractAssistantStreamSnapshot(ctx, partialAssistant, {
          throughIndex: priorSourceIndex,
          observedText: streamItemChanged ? "" : priorBlockText,
          final: !streamItemChanged && priorBlockFinal,
        });
        const nextBlock = extractAssistantStreamSnapshot(ctx, partialAssistant, {
          throughIndex: blockSourceIndex,
          ...(snapshot ? {} : { observedText: ctx.state.streamBlockText }),
          final: finalText,
        });
        reconcileBlockReplySnapshot(ctx, previousBlock, nextBlock);
        if (ctx.params.enforceFinalTag === true && nextBlock.verbatim) {
          blockVerbatim = { endsOnBlankLine: nextBlock.endsOnBlankLine };
        }
        if (projection?.kind === "final") {
          if (!projection.projector.matchesTrimmedSource && !projection.blockProjector) {
            projection.blockProjector = createAssistantVisibleStreamText("final_answer", {
              preserveTrailingWhitespace: true,
            });
            projection.blockProjector.replace(nextRawStreamText);
          }
          if (
            nextBlock.blockText === projection.blockProjector?.text &&
            ctx.blockChunker.sourceLength === nextBlock.blockText.length
          ) {
            projection.blockSourceLength = nextBlock.blockText.length;
          }
        }
      }
    }
    if (finalText && snapshot) {
      ctx.state.streamBlockText = content;
    }

    ctx.state.assistantStream = {
      raw: nextRawStreamText,
      text: cleanedText,
      blockVerbatim,
      projection,
    };

    if (!suppressReply && shouldEmit) {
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
          delta: releaseHeldSnapshot ? currentSourcePartial.text : replyDelta,
          replace: releaseHeldSnapshot || replace || undefined,
          phase: deliveryPhase,
        },
        { emitPartialReply: !currentSourcePartial.hold },
      );
    }
  }

  if (suppressReply || ctx.state.blockReplyBreak !== "text_end") {
    return undefined;
  }
  if (ctx.params.onBlockReply && ctx.blockChunking) {
    const projector = projection?.projector;
    const unsettled =
      finalAnswer &&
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
  if (finalText) {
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
