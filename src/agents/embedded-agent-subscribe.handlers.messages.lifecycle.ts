import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
import { markdownToIR } from "../../packages/markdown-core/src/ir.js";
import { detectToolCallShapedText } from "../../packages/tool-call-repair/src/index.js";
import { setReplyPayloadMetadata } from "../auto-reply/reply-payload.js";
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
  readPendingToolMediaReply,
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
import { getSteeringMessageIdentity } from "./sessions/steering-message-identity.js";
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

  if (ctx.state.pendingToolBlock) {
    void ctx.flushBlockReplyBuffer();
  }
  ctx.state.lastReasoningSent = undefined;
  ctx.resetAssistantMessageState(ctx.state.assistantTexts.length);
  ctx.state.assistantMessageStartIndex = ctx.state.assistantMessageIndex;
  ctx.state.assistantReplyToId = sourceMessageId;
  emitAssistantMessageStart(ctx);
}

export function handleMessageEnd(
  ctx: EmbeddedAgentSubscribeContext,
  evt: AgentEvent & { message: AgentMessage },
  assistantReasoning?: AssistantSnapshotReasoning,
): void | Promise<void> {
  const msg = evt.message;
  // A queued input can arrive before a retry emits its first assistant message.
  // Even an empty initial segment owns the sends inherited from the last attempt.
  if (
    msg.role === "user" &&
    (ctx.state.lastAssistant ||
      (ctx.state.answerSegments.length === 0 && getSteeringMessageIdentity(msg)))
  ) {
    // A completion hook may release these blocks after the input changes.
    // Only the first input can inherit sends from a preceding attempt.
    if (ctx.state.answerSegments.length === 0) {
      for (const block of ctx.state.deferredBlockReplies) {
        setReplyPayloadMetadata(block, { deferredFromFirstInput: true });
      }
    }
    ctx.state.answerSegments.push({
      textEnd: ctx.state.assistantTexts.length,
      messageEnd: ctx.state.assistantMessageIndex,
      finalMessageStart: ctx.state.assistantMessageStartIndex,
      lastAssistant: ctx.state.lastAssistant,
      keptAnswer: ctx.state.keptAnswer,
      sourceReplyDeliveryState: ctx.state.sourceReplyDeliveryState,
      // Later tools share the pending list. A retry must render this answer
      // with only the choices and delivery flags available before the new input.
      pendingToolMedia: readPendingToolMediaReply(ctx.state) ?? undefined,
      followingInputSends: { targets: 0, texts: 0, media: 0, sourceReplies: 0 },
    });
    ctx.state.inputAnswer = undefined;
    ctx.state.keptAnswer = undefined;
    ctx.state.sourceReplyDeliveryState = "missing";
    ctx.state.messageToolOnlySourceReplyDelivered = false;
    ctx.state.deterministicApprovalPromptPending = false;
    ctx.state.deterministicApprovalPromptSent = false;
    ctx.state.currentSourceMessagingToolSentTexts.length = 0;
    ctx.state.currentSourceSentMedia.length = 0;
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
  if (!suppressSourceReplyOutput) {
    emitReasoningEnd(ctx);
  }
  ctx.noteLastAssistant(assistantMessage);
  ctx.state.keptAnswer = undefined;
  if (suppressVisibleAssistantOutput) {
    appendRawMessage(() => extractEmbeddedAssistantText(assistantMessage));
    emitAssistantCommentaryStreamData(ctx, assistantMessage, true);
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
  const rawVisibleText = snapshot.text;
  appendRawMessage(getRawText);
  {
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
  const text =
    messageToolText === undefined
      ? rawVisibleText
      : extractAssistantVisibleText(
          scopeAssistantMessageToStreamBlock(assistantMessage, snapshot.parts[0]?.index, undefined),
          () => messageToolText,
        );
  const rawThinking =
    ctx.state.includeReasoning || ctx.state.streamReasoning
      ? extractAssistantThinking(assistantMessage) || extractThinkingFromTaggedText(getRawText())
      : "";
  ctx.resetPartialReplyDirectives();
  const parsedText = parseReplyDirectives(text);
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
    ctx.state.inputAnswer = undefined;
  }

  const onBlockReply = ctx.params.onBlockReply;
  emitPersistentReasoning(ctx, rawThinking);

  if (canEmitReply() && onBlockReply) {
    const assistantMessageIndex = ctx.state.assistantMessageIndex;
    const finalReply = { ...parsedText, text: cleanedText };
    const firstTool =
      ctx.params.draftOwnsCommentaryProgress &&
      ctx.params.onCommentaryText &&
      !assistantPhase &&
      assistantMessage.stopReason === "toolUse" &&
      cleanedText.trim()
        ? assistantMessage.content.findIndex((block) => block.type === "toolCall")
        : -1;
    if (firstTool > 0) {
      const tail = { ...assistantMessage, content: assistantMessage.content.slice(firstTool + 1) };
      ctx.state.pendingToolBlock = {
        assistantMessageIndex,
        reply: finalReply,
        afterTool: extractAssistantStreamSnapshot(ctx, tail).blockText,
      };
    }
    const pending = ctx.state.pendingToolBlock
      ? undefined
      : ctx.flushBlockReplyBuffer({
          assistantMessageIndex,
          final: true,
          finalReply,
        });
    if (pending) {
      void pending.catch((err: unknown) => {
        ctx.log.debug(`message_end block reply flush failed: ${String(err)}`);
      });
    }
  }
  if (answersInput) {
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
    ctx.emitReasoningStream(rawThinking);
  }

  if (
    !ctx.params.silentExpected &&
    !ctx.state.pendingToolBlock &&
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
