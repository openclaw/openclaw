import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
import { markdownToIR } from "../../packages/markdown-core/src/ir.js";
import { detectToolCallShapedText } from "../../packages/tool-call-repair/src/index.js";
import { parseReplyDirectives } from "../auto-reply/reply/reply-directives.js";
import { applyAssistantDeliveryDirectives } from "../config/sessions/transcript-assistant-delivery.js";
import { bindAgentAssistantSource, readAgentAssistantSource } from "../infra/agent-events.js";
import { extractTextFromChatContent } from "../shared/chat-content.js";
import { resolveAssistantMessagePhase } from "../shared/chat-message-content.js";
import { isToolCallBlockType } from "../shared/tool-block-contract.js";
import { prepareAgentRunTerminalReply } from "./agent-run-terminal-reply.js";
import {
  snapshotAssistantMessage,
  type AssistantSnapshotReasoning,
} from "./embedded-agent-subscribe.assistant-snapshot.js";
import {
  recordPendingAssistantReplyDirectives,
  resolveManagedStreamMediaUrls,
} from "./embedded-agent-subscribe.handlers.messages.replies.js";
import {
  extractAssistantStreamSnapshot,
  reconcileBlockReplySnapshot,
} from "./embedded-agent-subscribe.handlers.messages.snapshot.js";
import {
  emitAssistantCommentaryStreamData,
  emitAssistantMessageStart,
  emitPersistentReasoning,
  emitReasoningEnd,
  extractStandaloneMessageToolText,
  shouldSuppressSourceReplyOutput,
  isOpenAiCompletionsAssistantMessage,
  isSubscribeTranscriptOnlyOpenClawAssistantMessage,
  resolveAssistantStreamBlockIndex,
  resolveAssistantStreamItemId,
  scopeAssistantMessageToStreamBlock,
  shouldSuppressDeterministicApprovalOutput,
} from "./embedded-agent-subscribe.handlers.messages.stream.js";
import type { EmbeddedAgentSubscribeContext } from "./embedded-agent-subscribe.handlers.types.js";
import { appendRawStream } from "./embedded-agent-subscribe.raw-stream.js";
import {
  createThinkingTagStreamState,
  extractAssistantThinking,
  extractAssistantVisibleText,
  extractEmbeddedAssistantText,
  extractThinkingFromTaggedText,
  promoteThinkingTagsToBlocks,
} from "./embedded-agent-utils.js";
import type { AgentEvent, AgentMessage } from "./runtime/index.js";
import { normalizeToolPolicyName } from "./tool-policy.js";

function isRegisteredToolName(
  toolName: string | undefined,
  registeredToolNames: ReadonlySet<string> | undefined,
): boolean | undefined {
  if (!toolName || !registeredToolNames) {
    return undefined;
  }
  const normalized = normalizeToolPolicyName(toolName);
  for (const registeredToolName of registeredToolNames) {
    if (normalizeToolPolicyName(registeredToolName) === normalized) {
      return true;
    }
  }
  return false;
}

export function handleMessageStart(
  ctx: EmbeddedAgentSubscribeContext,
  evt: AgentEvent & { message: AgentMessage },
  sourceMessageId?: string,
) {
  const msg = evt.message;
  if (msg?.role !== "assistant" || isSubscribeTranscriptOnlyOpenClawAssistantMessage(msg)) {
    return;
  }

  // Persistent reasoning spans all text items in this provider message.
  ctx.state.lastReasoningSent = undefined;
  // Only message_start opens another message's stream and block replies.
  ctx.resetAssistantMessageState(ctx.state.assistantTexts.length);
  ctx.state.assistantMessageStartIndex = ctx.state.assistantMessageIndex;
  ctx.state.assistantReplyToId = sourceMessageId;
  // Use assistant message_start as the earliest "writing" signal for typing.
  emitAssistantMessageStart(ctx);
}

export function handleMessageEnd(
  ctx: EmbeddedAgentSubscribeContext,
  evt: AgentEvent & { message: AgentMessage },
  assistantReasoning?: AssistantSnapshotReasoning,
): void | Promise<void> {
  const msg = evt.message;
  if (msg.role === "user" && ctx.state.lastAssistant) {
    ctx.state.answerSegments.push({
      textEnd: ctx.state.assistantTexts.length,
      messageEnd: ctx.state.assistantMessageIndex,
      finalMessageStart: ctx.state.assistantMessageStartIndex,
      lastAssistant: ctx.state.lastAssistant,
      keptAnswer: ctx.state.keptAnswer,
      sourceReplyDeliveryState: ctx.state.sourceReplyDeliveryState,
    });
    ctx.state.inputAnswer = undefined;
    ctx.state.keptAnswer = undefined;
    ctx.state.sourceReplyDeliveryState = "missing";
    ctx.state.messageToolOnlySourceReplyDelivered = false;
    ctx.state.activityRecap = undefined;
    ctx.state.yieldActivityRecap = undefined;
    ctx.state.deterministicApprovalPromptPending = false;
    ctx.state.deterministicApprovalPromptSent = false;
    ctx.state.currentSourceMessagingToolSentTexts.length = 0;
    ctx.state.lastAssistant = undefined;
    return;
  }
  if (msg?.role !== "assistant" || isSubscribeTranscriptOnlyOpenClawAssistantMessage(msg)) {
    return;
  }

  ctx.state.commentaryTextProjection = undefined;
  ctx.state.commentaryDelta = undefined;
  ctx.state.commentaryStreams = undefined;
  ctx.state.commentaryAppend = undefined;
  // Transcript-only messages never reach the provider, so this counts exactly
  // the completed model round trips consumers see as `assistantTurns`.
  ctx.state.assistantTurnCount += 1;
  const assistantMessage = msg;
  const assistantPhase = resolveAssistantMessagePhase(assistantMessage);
  const suppressVisibleAssistantOutput = assistantPhase === "commentary";
  const suppressDeterministicApprovalOutput = shouldSuppressDeterministicApprovalOutput(ctx.state);
  const suppressSourceReplyOutput = shouldSuppressSourceReplyOutput(ctx, assistantMessage);
  const canEmitReply = () =>
    !ctx.params.silentExpected &&
    !suppressDeterministicApprovalOutput &&
    !suppressSourceReplyOutput;
  const diagnosticSessionId = (ctx.params.session as { id?: string }).id;
  const appendRawMessage = (getText: () => string) =>
    appendRawStream(
      () => ({
        ts: Date.now(),
        event: "assistant_message_end",
        runId: ctx.params.runId,
        sessionId: diagnosticSessionId,
        rawText: getText(),
        rawThinking: extractAssistantThinking(assistantMessage),
      }),
      ctx.params.sessionKey,
    );
  // Provider completion can omit thinking_end; close the visible lane before final output.
  if (!suppressSourceReplyOutput) {
    emitReasoningEnd(ctx);
  }
  ctx.noteLastAssistant(assistantMessage);
  // Only a silent stop below can keep the earlier answer; any other message replaces it.
  ctx.state.keptAnswer = undefined;
  if (suppressVisibleAssistantOutput) {
    appendRawMessage(() => extractEmbeddedAssistantText(assistantMessage));
    emitAssistantCommentaryStreamData(ctx, assistantMessage, true);
    // Commentary-tagged tool turns can still carry durable reasoning under /reasoning on.
    const suppressedTrimmedReasoning = ctx.state.includeReasoning
      ? extractAssistantThinking(assistantMessage)
      : "";
    emitPersistentReasoning(ctx, suppressedTrimmedReasoning);
    return;
  }
  const sourceContent = assistantMessage.content;
  promoteThinkingTagsToBlocks(assistantMessage);

  let rawText: string | undefined;
  const getRawText = () => (rawText ??= extractEmbeddedAssistantText(assistantMessage));
  const snapshot = extractAssistantStreamSnapshot(ctx, assistantMessage);
  const preparedReply = prepareAgentRunTerminalReply({ rawText: snapshot.rawText });
  ctx.state.yieldActivityRecap =
    assistantMessage.stopReason === "stop" || assistantMessage.stopReason === "toolUse"
      ? preparedReply.activityRecap
      : undefined;
  // The snapshot's protocol accumulator already removed the raw control line.
  // Render its prepared source directly; feeding the suffix back through it would
  // incorrectly silence a visible suffix that itself spells NO_REPLY.
  const rawVisibleText = snapshot.text;
  appendRawMessage(getRawText);
  {
    // Detect text pretending to call a tool only when no real invocation was emitted.
    const structuredToolInvocation = assistantMessage.content.some((block) =>
      isToolCallBlockType(block.type),
    );
    const text =
      extractTextFromChatContent(assistantMessage.content, {
        joinWith: "\n",
        normalizeText: (chunk) => chunk.trim(),
      }) ?? "";
    const toolDetection = structuredToolInvocation ? null : detectToolCallShapedText(text);
    if (toolDetection) {
      const provider = normalizeOptionalString(assistantMessage.provider);
      const model = normalizeOptionalString(assistantMessage.model);
      const registeredTool = isRegisteredToolName(toolDetection.toolName, ctx.builtinToolNames);
      const sessionId = normalizeOptionalString(diagnosticSessionId);
      ctx.log.warn(
        "Assistant reply looks like a tool call, but no structured tool invocation was emitted; treating it as text.",
        {
          runId: ctx.params.runId,
          ...(sessionId ? { sessionId } : {}),
          ...(provider ? { provider } : {}),
          ...(model ? { model } : {}),
          pattern: toolDetection.kind,
          ...(toolDetection.toolName ? { toolName: toolDetection.toolName } : {}),
          ...(registeredTool !== undefined ? { registeredTool } : {}),
        },
      );
    }
    // Parsed headers need a bracket or angle delimiter, written literally or as an entity.
    const roleDetection =
      text.includes("[") || text.includes("<") || text.includes("&")
        ? markdownToIR(text, {
            assistantTranscriptRoleHeaders: true,
            enableSpoilers: true,
            linkify: false,
            tableMode: "off",
          }).annotations?.[0]
        : undefined;
    if (roleDetection?.type === "assistant_transcript_role") {
      const provider = normalizeOptionalString(assistantMessage.provider);
      const model = normalizeOptionalString(assistantMessage.model);
      const sessionId = normalizeOptionalString(diagnosticSessionId);
      ctx.log.warn(
        "Assistant reply contains transcript-role-looking text; treating it as inert assistant text.",
        {
          runId: ctx.params.runId,
          ...(sessionId ? { sessionId } : {}),
          ...(provider ? { provider } : {}),
          ...(model ? { model } : {}),
          pattern: roleDetection.kind,
          role: roleDetection.role,
        },
      );
    }
  }
  const messageToolText = extractStandaloneMessageToolText(rawVisibleText, {
    allowRoutedReply: isOpenAiCompletionsAssistantMessage(assistantMessage),
    allowCurrentSourceReply:
      ctx.params.sourceReplyDeliveryMode === "message_tool_only" &&
      ctx.builtinToolNames?.has("message") === true,
  });
  // JSON decoding can introduce control syntax after snapshot sanitization.
  // Retain the selected text phase without requiring another outer <final> envelope.
  const text =
    messageToolText === undefined
      ? rawVisibleText
      : extractAssistantVisibleText(
          scopeAssistantMessageToStreamBlock(assistantMessage, snapshot.parts[0]?.index, undefined),
          () => messageToolText,
        );
  // Exact NO_REPLY stays silent. The legacy rewrite (silentReplyRewrite) was
  // removed by contract; global messaging-tool send evidence is not a
  // user-route reply and must never be mirrored into the final payload.
  const rawThinking =
    ctx.state.includeReasoning || ctx.state.streamReasoning
      ? extractAssistantThinking(assistantMessage) || extractThinkingFromTaggedText(getRawText())
      : "";
  ctx.resetPartialReplyDirectives();
  const parsedText = parseReplyDirectives(text);
  // Final media is emitted after the buffered text drains, never on its first chunk.
  recordPendingAssistantReplyDirectives(ctx.state, parsedText);
  const cleanedText = parsedText.text;
  const { mediaUrls } = resolveSendableOutboundReplyParts(parsedText, { text: "" });
  const managedMediaUrls = resolveManagedStreamMediaUrls(ctx.state, mediaUrls);

  const sourceMessage = { ...assistantMessage, content: sourceContent };
  const sourceSnapshot =
    sourceContent === assistantMessage.content
      ? snapshot
      : extractAssistantStreamSnapshot(ctx, sourceMessage);
  const resolveSourceIndex = (contentIndex: number | undefined, itemId: string | undefined) =>
    resolveAssistantStreamBlockIndex(sourceMessage, contentIndex, itemId) ?? -1;
  const lastIndex = resolveSourceIndex(
    ctx.state.lastAssistantStreamContentIndex,
    ctx.state.lastAssistantStreamItemId,
  );
  // Draining hidden reasoning or NO_REPLY consumes source without preparing a
  // visible reply. A final replacement must rebuild that logical reply in full.
  if (ctx.state.lastBlockReplyText == null) {
    ctx.blockChunker.reset();
    ctx.state.blockReplyScopeStart = undefined;
  }
  if (ctx.blockChunker.consumedLength === 0 && !ctx.blockChunker.hasBuffered()) {
    const preparedIndex =
      ctx.state.lastAssistantTextMessageIndex >= ctx.state.assistantMessageStartIndex
        ? resolveSourceIndex(
            ctx.state.lastAssistantTextContentIndex,
            ctx.state.lastAssistantTextItemId,
          )
        : -1;
    if (preparedIndex >= 0) {
      ctx.state.blockReplyScopeStart = {
        contentIndex: preparedIndex,
        itemId: resolveAssistantStreamItemId({
          contentIndex: preparedIndex,
          message: sourceMessage,
        }),
        after: true,
      };
    }
  }
  const previousBlock = extractAssistantStreamSnapshot(ctx, sourceMessage, {
    throughIndex: lastIndex >= 0 ? lastIndex : undefined,
    observedText: ctx.state.streamBlockText,
    final: ctx.state.streamBlockFinal,
  });
  reconcileBlockReplySnapshot(
    ctx,
    previousBlock,
    text === rawVisibleText ? sourceSnapshot : { ...snapshot, blockText: cleanedText },
  );
  const lastSourceIndex = sourceSnapshot.parts.at(-1)?.index;
  if (lastIndex >= 0 && lastSourceIndex !== undefined && lastSourceIndex > lastIndex) {
    ctx.state.lastAssistantStreamContentIndex = lastSourceIndex;
  }

  const finalizeMessageEnd = () => {
    ctx.state.deltaBuffer = "";
    ctx.state.streamBlockText = "";
    ctx.state.streamBlockFinal = false;
    ctx.state.blockReplyScopeStart = undefined;
    ctx.state.thinkingTagStream = createThinkingTagStreamState();
    ctx.state.deltaBufferIsCommentary = false;
    ctx.state.hasFlushedPartialText = false;
    ctx.blockChunker.reset();
    // Late text_end events still use the partial lane's tag/inline state.
    const { reasoningDepth, final, inlineCode } = ctx.state.partialBlockState;
    ctx.state.partialBlockState = { reasoningDepth, final, inlineCode };
    ctx.state.assistantStream = undefined;
    ctx.state.reasoningStreamOpen = false;
  };

  if (canEmitReply()) {
    ctx.emitAssistantStreamData(
      {
        text: cleanedText,
        delta: "",
        mediaUrls: mediaUrls.length ? mediaUrls : undefined,
        managedMediaUrls: managedMediaUrls.length ? managedMediaUrls : undefined,
        phase: assistantPhase,
      },
      { finalMessage: true },
    );
  }

  const finalAssistantText = ctx.params.silentExpected ? "" : cleanedText;
  // Each streamed item rotates the text baseline, so hidden commentary after the answer would
  // re-add the answer under the commentary's index. The last visible item's text is already
  // recorded for this message in that case.
  const lastVisibleItemRecorded =
    lastSourceIndex !== undefined &&
    ctx.state.lastAssistantTextMessageIndex >= ctx.state.assistantMessageStartIndex &&
    resolveSourceIndex(
      ctx.state.lastAssistantTextContentIndex,
      ctx.state.lastAssistantTextItemId,
    ) === lastSourceIndex;
  const addedDuringMessage =
    ctx.state.assistantTexts.length > ctx.state.assistantTextBaseline || lastVisibleItemRecorded;
  const chunkerHasBuffered = Boolean(ctx.params.onBlockReply) && ctx.blockChunker.hasBuffered();
  ctx.finalizeAssistantTexts({
    text: finalAssistantText,
    addedDuringMessage,
    chunkerHasBuffered,
  });
  const answersInput =
    !ctx.params.silentExpected &&
    assistantMessage.stopReason === "stop" &&
    assistantMessage.endTurn !== false &&
    preparedReply.terminalReply.disposition === "visible" &&
    Boolean(cleanedText.trim() || mediaUrls.length > 0);
  // A NO_REPLY or empty stop without attachment or speech adds nothing to an answer this
  // input already completed, so that answer stays the turn's reply. Persistence may already
  // have moved voice and TTS directives into delivery facts.
  const addsNothing =
    assistantMessage.stopReason === "stop" &&
    (preparedReply.terminalReply.disposition !== "visible" || !cleanedText.trim()) &&
    mediaUrls.length === 0 &&
    !parsedText.audioAsVoice &&
    !assistantMessage.openclawDelivery?.audioAsVoice &&
    !assistantMessage.openclawDelivery?.tts?.text?.trim();
  ctx.state.keptAnswer = addsNothing ? ctx.state.inputAnswer : undefined;
  if (
    !addsNothing &&
    assistantMessage.stopReason !== "toolUse" &&
    assistantMessage.endTurn !== false
  ) {
    // Any other outcome, including a silent attachment, speech or a cut-off response,
    // supersedes that answer. Tool-call progress and an interim stop do not.
    ctx.state.inputAnswer = undefined;
  }

  const onBlockReply = ctx.params.onBlockReply;
  // Providers without thinking_end still deliver reasoning before the terminal answer drain.
  emitPersistentReasoning(ctx, rawThinking);

  if (canEmitReply() && onBlockReply) {
    // Reconcile source first, then finalize the parser and attachment selection
    // together. Replaying provider events here would rotate logical-item state.
    const pending = ctx.flushBlockReplyBuffer({
      assistantMessageIndex: ctx.state.assistantMessageIndex,
      final: true,
      finalReply: { ...parsedText, text: cleanedText },
    });
    if (pending) {
      void pending.catch((err: unknown) => {
        ctx.log.debug(`message_end block reply flush failed: ${String(err)}`);
      });
    }
  }
  if (answersInput) {
    // Like the completed terminal, retain this run's prepared bytes (projections mutate the
    // original) and index them by the last recorded text, which the flush above may add.
    ctx.state.inputAnswer = {
      assistant: applyAssistantDeliveryDirectives(
        snapshotAssistantMessage(assistantMessage, assistantReasoning).snapshot,
      ),
      messageIndex: ctx.state.lastAssistantTextMessageIndex,
    };
    const sourceReceipt = readAgentAssistantSource(assistantMessage);
    if (sourceReceipt) {
      bindAgentAssistantSource(ctx.state.inputAnswer.assistant, sourceReceipt);
    }
  }

  if (!ctx.params.silentExpected && rawThinking) {
    // Emit-always: bus/archive get message-end thinking regardless of the
    // streamReasoning rendering setting (gated inside emitReasoningStream).
    ctx.emitReasoningStream(rawThinking);
  }

  if (
    !ctx.params.silentExpected &&
    ctx.state.blockReplyBreak === "message_end" &&
    ctx.params.onBlockReplyFlush
  ) {
    const flushBlockReplyBufferResult = ctx.flushBlockReplyBuffer();
    if (isPromiseLike<void>(flushBlockReplyBufferResult)) {
      return flushBlockReplyBufferResult
        .then(() => ctx.params.onBlockReplyFlush?.({ reason: "message_end" }))
        .finally(finalizeMessageEnd);
    }
    const onBlockReplyFlushResult = ctx.params.onBlockReplyFlush({ reason: "message_end" });
    if (isPromiseLike<void>(onBlockReplyFlushResult)) {
      return onBlockReplyFlushResult.finally(finalizeMessageEnd);
    }
  }

  finalizeMessageEnd();
}
