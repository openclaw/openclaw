import { parseDateStringTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { formatErrorMessage } from "../infra/errors.js";
import type { CliBackendParsedJsonlEvent } from "../plugins/cli-backend.types.js";
import { prepareAgentRunTerminalReply } from "./agent-run-terminal-reply.js";
import type {
  CliJsonlStreamingParserOptions,
  CliOutput,
  CliPreToolText,
  CliUsage,
} from "./cli-output-contracts.js";
import type { CliEventProjectionState, ThinkingTracker } from "./cli-output-events.js";
import {
  createLeadingTaggedReasoningRouter,
  createToolUseTracker,
  dispatchClaudeCliStreamingToolEvent,
  dispatchClaudeCliThinking,
  dispatchGeminiCliStreamingToolEvent,
  partitionLeadingTaggedReasoning,
  projectCliBackendEvent,
  projectCliTaggedReasoning,
} from "./cli-output-events.js";
import * as cliOutputLifecycle from "./cli-output-lifecycle.js";
import { createClaudeNativeReplies } from "./cli-output-native-replies.js";
import {
  claudeSnapshotEndsAtTool,
  decodeCliRecords,
  isClaudeStreamJsonDialect,
  isClaudeSyntheticNoResponse,
  isClaudeSubagentRecord,
  isClaudeToolUseBlockType,
  isGeminiStreamJsonDialect,
  missingMessageBoundarySeparator,
  parseClaudeCliJsonlResult,
  parseClaudeCliStreamingDelta,
  pickCliResumeCheckpointId,
  pickCliSessionId,
  preferGeminiCliStreamJsonError,
  readClaudeAttributedSubagentProgressId,
  preferStreamedClaudeTextOverResult,
  readGeminiCliStreamJsonError,
  supportsCliJsonlToolEvents,
} from "./cli-output-records.js";
import { appendCliResultText, recordItemText, withCliRawFinalText } from "./cli-output-results.js";
import {
  chargeClaudeStreamJsonLine,
  CLI_STREAM_JSON_OUTPUT_LIMITS,
  frameBoundedCliJsonlChunk,
  streamJsonOutputLimitErrorText,
} from "./cli-output-stream-limits.js";
import { resolveCliStreamOutput } from "./cli-output-stream-output.js";
import { createCliUsageObserver } from "./cli-output-usage.js";
const CLAUDE_SYNTHETIC_NO_RESPONSE_ERROR = "Claude CLI returned a synthetic no-response result.";

export function createCliJsonlStreamingParser(params: CliJsonlStreamingParserOptions) {
  const { backend, providerId } = params;
  const claudeStreamJson = isClaudeStreamJsonDialect(params);
  const geminiStreamJson = isGeminiStreamJsonDialect(params);
  const supportsToolEvents = supportsCliJsonlToolEvents(params);
  const lineBuffer = { pending: "" };
  let assistantText = "";
  let customThinkingText = "";
  let pendingClaudeText = "";
  let currentClaudeMessageId: string | undefined;
  let currentClaudeMessageText = "";
  // Raw Claude text after the last completed native text record; an interruption can cut it off.
  let pendingNativeText: string | undefined;
  const nativeReplies = createClaudeNativeReplies(
    params,
    () => assistantText.length + pendingClaudeText.length,
  );
  let pendingMessageSeparator = false;
  let currentMessageStart = 0;
  let coveredThrough = 0;
  let preToolText: CliPreToolText[] | undefined;
  let segmentStart = 0;
  // Streamed text from this offset on is still a candidate to outrank the
  // result envelope; every non-tool boundary or interim result restarts it.
  let preserveFrom = 0;
  // Commentary-buffered text skips emitClaudeVisibleText's boundary handling;
  // this diagnostics-only offset marks where its current message starts.
  let flushedMessageStart = 0;
  let sawToolUseSinceText = false;
  let currentMessageHadToolUse = false;
  let previousMessageHadToolUse = false;
  let sessionId: string | undefined;
  let resumeCheckpointId: string | undefined;
  let usage: CliUsage | undefined;
  let diagnosticUsage: CliUsage | undefined;
  const observeUsage = createCliUsageObserver(params);
  let output: CliOutput | null = null;
  let parseErrorText = "";
  let rawChars = 0;
  let rawLines = 0;
  let countedFrames = 0;
  const texts: string[] = [];
  // The last item text is the final message only until a later message or tool
  // call begins; boundary flags set before that text must not blank it.
  let finalItemText: string | undefined;
  let sawCustomJsonlEvent = false;
  let sawGeminiStructuredOutput = false;
  let sawTerminalResult = false;
  let sawClaudeSyntheticNoResponse = false;
  const toolTracker = createToolUseTracker();
  const reportToolEvents = Boolean(params.onToolUseStart || params.onToolResult);
  const trackTools = claudeStreamJson || reportToolEvents || Boolean(params.onToolInputDelta);
  const outputLimits = CLI_STREAM_JSON_OUTPUT_LIMITS;
  // Classification is keyed on consumer presence so reclassified pre-tool text
  // always has a destination; a separate enable flag let it be dropped.
  const classifyClaudeCommentary = Boolean(params.onCommentaryText) && supportsToolEvents;
  const thinkingTracker: ThinkingTracker = {
    streamedByIndex: new Map(),
    highestStreamedIndex: Number.NEGATIVE_INFINITY,
    emittedText: "",
    nextSyntheticBlockIndex: 0,
    progressTokens: 0,
  };
  const trackMissingText = claudeStreamJson && params.onNativeReply && !classifyClaudeCommentary;
  let taggedReasoningRouter = createLeadingTaggedReasoningRouter();
  let currentTaggedReasoningText = "";

  const appendAssistantText = (delta: string) => {
    assistantText += delta;
    params.onAssistantDelta({ text: assistantText, delta, sessionId, usage });
  };

  const flushPendingClaudeText = (kind: "assistant" | "commentary") => {
    if (!pendingClaudeText) {
      return;
    }
    const text = kind === "commentary" ? pendingClaudeText.trim() : pendingClaudeText;
    pendingClaudeText = "";
    if (kind === "assistant") {
      // A flushed assistant segment after a boundary starts a fresh
      // final-message segment; commentary routing never touches it.
      if (pendingMessageSeparator || sawToolUseSinceText) {
        flushedMessageStart = assistantText.length;
      }
      pendingMessageSeparator = false;
      sawToolUseSinceText = false;
      appendAssistantText(text);
    } else {
      nativeReplies.flushCommentary(assistantText.length);
      if (text) {
        params.onCommentaryText?.(text);
      }
    }
  };

  const beginToolSegment = () => {
    sawToolUseSinceText = true;
    finalItemText = undefined;
    currentMessageHadToolUse = true;
    flushPendingClaudeText("commentary");
  };

  const emitClaudeVisibleText = (delta: string) => {
    if (!delta) {
      return;
    }
    if (classifyClaudeCommentary) {
      pendingClaudeText += delta;
      return;
    }
    // A tool_use block starts a new post-tool segment even inside one assistant
    // message; only tool-split boundaries may later outrank the result envelope.
    // A message boundary is a tool split only when the PREVIOUS message used a
    // tool: a tool-first fresh message must not connect an earlier draft, while
    // a tool-using message keeps its text connected across its own boundary.
    let separator = "";
    if (assistantText && (pendingMessageSeparator || sawToolUseSinceText)) {
      separator = missingMessageBoundarySeparator(assistantText, delta);
      currentMessageStart = assistantText.length + separator.length;
      // Text before a non-tool boundary may be a superseded draft; only text
      // connected to the result through tool splits stays a candidate.
      if (pendingMessageSeparator && !previousMessageHadToolUse) {
        preserveFrom = currentMessageStart;
      }
    }
    pendingMessageSeparator = false;
    sawToolUseSinceText = false;
    appendAssistantText(`${separator}${delta}`);
  };

  const routeTaggedReasoningDeltas = (
    deltas: Parameters<typeof projectCliTaggedReasoning>[0]["deltas"],
    currentText = currentTaggedReasoningText,
  ) => {
    currentTaggedReasoningText = projectCliTaggedReasoning({
      deltas,
      currentText,
      hasNativeThinking: Boolean(thinkingTracker.emittedText),
      onThinkingDelta: params.onThinkingDelta,
      onVisibleText: emitClaudeVisibleText,
    });
  };

  const finishTaggedReasoningMessage = () => {
    if (claudeStreamJson) {
      routeTaggedReasoningDeltas(taggedReasoningRouter.finish());
    }
  };

  const beginClaudeMessage = (messageId?: string) => {
    finishTaggedReasoningMessage();
    taggedReasoningRouter = createLeadingTaggedReasoningRouter();
    currentTaggedReasoningText = "";
    pendingMessageSeparator = true;
    finalItemText = undefined;
    previousMessageHadToolUse = currentMessageHadToolUse;
    currentMessageHadToolUse = false;
    currentClaudeMessageId = messageId;
    currentClaudeMessageText = "";
  };

  // Diagnostics need the model's final message alone; `text` stays the
  // cumulative delivery reply. The final message is the last streamed segment,
  // empty when a new message began or a tool call followed its last text.
  const finalStreamedMessageText = () =>
    finalItemText?.trim() ??
    (pendingMessageSeparator || sawToolUseSinceText
      ? ""
      : assistantText.slice(Math.max(currentMessageStart, flushedMessageStart)).trim());

  const accountOutput = (chars: number, countsFrame = false): boolean => {
    rawChars += chars;
    if (countsFrame && ++countedFrames > outputLimits.maxTurnLines) {
      parseErrorText = streamJsonOutputLimitErrorText("lines", outputLimits.maxTurnLines);
    } else if (rawChars > outputLimits.maxTurnRawChars) {
      parseErrorText = streamJsonOutputLimitErrorText("raw", outputLimits.maxTurnRawChars);
    } else {
      return true;
    }
    lineBuffer.pending = "";
    return false;
  };

  const observeSessionId = (parsed: Record<string, unknown>) => {
    const parsedSessionId = pickCliSessionId(parsed, backend);
    if (parsedSessionId && parsedSessionId !== sessionId) {
      sessionId = parsedSessionId;
      // A rejected Claude launch reports an ID for diagnostics without creating a transcript.
      const rejectedBeforeFirstTurn =
        claudeStreamJson &&
        parsed.type === "result" &&
        parsed.is_error === true &&
        parsed.num_turns === 0;
      if (!rejectedBeforeFirstTurn) {
        params.onSessionId?.(parsedSessionId);
      }
    }
  };

  const handleCustomJsonlLine = (line: string, rawLine: string): boolean => {
    const lifecycle = cliOutputLifecycle.parseCliBackendLifecycleLine({
      line,
      backendId: providerId,
      backend,
      parse: params.parseJsonlLifecycleEvent,
      observe: params.onJsonlLine,
    });
    let events: readonly CliBackendParsedJsonlEvent[];
    if (lifecycle) {
      if ("errorText" in lifecycle) {
        parseErrorText = lifecycle.errorText;
        return true;
      }
      events = [];
    } else {
      try {
        const parsed = params.parseJsonlEvent?.(line, { backendId: providerId, backend });
        if (parsed == null) {
          return false;
        }
        events = "kind" in parsed ? [parsed] : parsed;
      } catch (error) {
        parseErrorText = truncateUtf16Safe(
          `CLI backend ${providerId} JSONL parser failed: ${formatErrorMessage(error)}`,
          500,
        );
        return true;
      }
    }
    if (claudeStreamJson && !accountOutput(rawLine.length + 1)) {
      return true;
    }
    if (lifecycle) {
      for (const parsed of decodeCliRecords(line)) {
        observeSessionId(parsed);
      }
      for (const event of lifecycle.events) {
        params.onCompaction?.(cliOutputLifecycle.projectCliBackendLifecycleEvent(event));
      }
    }
    for (const event of events) {
      if (event.kind === "result") {
        sawTerminalResult = true;
      }
      const previousOutput = output;
      const state: CliEventProjectionState = {
        assistantText,
        customThinkingText,
        sessionId,
        usage,
        output,
        sawCustomJsonlEvent,
      };
      projectCliBackendEvent({ ...params, event, state, texts, toolTracker });
      ({ assistantText, customThinkingText, sessionId, usage, output, sawCustomJsonlEvent } =
        state);
      // Custom events carry no message boundaries: a tool start begins the next
      // final-message segment, so pre-tool narration is never the final message.
      if (event.kind === "toolStart") {
        currentMessageStart = assistantText.length;
      } else if (event.kind === "result" && output && !output.errorText) {
        // A metadata-only result keeps the earlier result's final message.
        const prior = previousOutput?.rawFinalText ?? previousOutput?.text.trim();
        const finalText = event.text?.trim() || (prior ?? finalStreamedMessageText());
        output = withCliRawFinalText(output, finalText);
      }
    }
    return true;
  };

  // Committed or rejected text cannot join the next reply through a tool split.
  const resetReplySegment = () => {
    nativeReplies.start(undefined);
    segmentStart = assistantText.length;
    currentMessageStart = segmentStart;
    preserveFrom = segmentStart;
    pendingMessageSeparator = false;
    sawToolUseSinceText = false;
    currentMessageHadToolUse = false;
    previousMessageHadToolUse = false;
  };

  const handleParsedRecord = (parsed: Record<string, unknown>) => {
    if (parseErrorText) {
      return;
    }
    const attributedParentToolUseId = readClaudeAttributedSubagentProgressId(parsed);
    if (attributedParentToolUseId) {
      params.onAttributedSubagentProgress?.(attributedParentToolUseId);
    }
    if (
      claudeStreamJson &&
      parsed.type === "system" &&
      parsed.subtype === "init" &&
      !isClaudeSubagentRecord(parsed)
    ) {
      params.onObservedModel?.(parsed.model);
      try {
        params.onNativeTools?.(parsed.tools, pickCliSessionId(parsed, backend));
      } catch (error) {
        parseErrorText = truncateUtf16Safe(formatErrorMessage(error), 500);
        return;
      }
    }
    const interim = parsed.openclaw_interim_result === true;
    if (parsed.type === "result" && !interim && supportsToolEvents) {
      sawTerminalResult = true;
    }
    let nativeSource: string | false = false;
    observeSessionId(parsed);
    ({ usage, diagnosticUsage } = observeUsage(parsed, usage));
    const assistant =
      parsed.type === "assistant" && isRecord(parsed.message) && !isClaudeSubagentRecord(parsed)
        ? parsed.message
        : undefined;
    if (assistant) {
      if (claudeStreamJson) {
        // The failed result repeats this diagnostic. Keep it out of live and mirrored replies.
        if (parsed.error === "authentication_failed") {
          params.onAssistantMessage?.(assistant);
          return;
        }
        const messageId = typeof assistant.id === "string" ? assistant.id : undefined;
        if (messageId && currentClaudeMessageId && messageId !== currentClaudeMessageId) {
          beginClaudeMessage(messageId);
        }
        // A first snapshot can name the message whose deltas have already arrived.
        currentClaudeMessageId ??= messageId;
      }
      const nativeId = pickCliResumeCheckpointId({ backend, providerId, parsed });
      resumeCheckpointId = nativeId ?? resumeCheckpointId;
      nativeSource = nativeReplies.record(
        parsed,
        sessionId,
        nativeId,
        preToolText || output?.preToolText ? rawLines : undefined,
      );
      if (nativeSource) {
        pendingNativeText = "";
      }
      params.onAssistantMessage?.(assistant);
      params.onObservedModel?.(assistant.model);
      if (claudeStreamJson && isClaudeSyntheticNoResponse(parsed)) {
        sawClaudeSyntheticNoResponse = true;
      }
    }
    const geminiErrorText = geminiStreamJson && readGeminiCliStreamJsonError(parsed);
    if (
      geminiStreamJson &&
      (parsed.type === "tool_use" || parsed.type === "tool_result" || parsed.type === "result")
    ) {
      sawGeminiStructuredOutput = true;
      // A Gemini tool call ends the message before it, like a tool_use block.
      sawToolUseSinceText ||= parsed.type === "tool_use";
    }
    if (geminiErrorText) {
      output = {
        text: "",
        sessionId,
        usage,
        errorText: preferGeminiCliStreamJsonError(output?.errorText, geminiErrorText),
      };
      return;
    }

    const stopHook = claudeStreamJson ? nativeReplies.observe(parsed) : undefined;
    if (parsed.type === "result" || stopHook) {
      finishTaggedReasoningMessage();
      flushPendingClaudeText("assistant");
    }

    if (stopHook === "refused") {
      assistantText = nativeReplies.reject(assistantText);
      coveredThrough = Math.min(coveredThrough, assistantText.length);
      const retained = preToolText?.filter((part) => part.offset < assistantText.length);
      preToolText = retained?.length ? retained : undefined;
      params.onAssistantDelta({ text: assistantText, delta: "", replace: true, sessionId, usage });
      resumeCheckpointId = undefined;
      pendingNativeText = "";
    }
    if (stopHook) {
      resetReplySegment();
    }

    const result = parseClaudeCliJsonlResult({ backend, providerId, parsed, sessionId, usage });
    if (result) {
      // A result settles its streamed text; only a turn cut off before one leaves a tail.
      pendingNativeText &&= "";
      // A stopped turn is only a failure when nothing was delivered; text
      // streamed before the stop is still the reply, so this one defers until
      // the resolved text below is known.
      const stoppedTurn = result.terminalFailure?.reason === "turn_stopped";
      if (result.errorText && !stoppedTurn) {
        output = result;
        return;
      }
      if (claudeStreamJson && result.text) {
        const taggedResult = partitionLeadingTaggedReasoning(result.text, true);
        if (!taggedResult.pending && taggedResult.reasoningText) {
          if (
            !thinkingTracker.emittedText &&
            taggedResult.reasoningText !== currentTaggedReasoningText
          ) {
            routeTaggedReasoningDeltas(
              [{ kind: "thinking", text: taggedResult.reasoningText }],
              "",
            );
          }
          result.text = taggedResult.visibleText.trim();
        }
      }
      // Empty terminal result can follow already-streamed text; keep that text.
      const streamedText = assistantText.slice(segmentStart).trim();
      const preservedCandidate = assistantText.slice(preserveFrom).trim();
      const keepStreamed = preferStreamedClaudeTextOverResult({
        streamedText: preservedCandidate,
        finalMessageText: assistantText.slice(currentMessageStart).trim(),
        resultText: result.text.trim(),
      });
      const nextText = (
        keepStreamed ? preservedCandidate : result.text || streamedText || texts.join("\n").trim()
      ).trim();
      const { text, textParts, completedText } = appendCliResultText(output, nextText);
      const partIndex = textParts.length - 1;
      let accepted = output?.preToolText;
      if (completedText && preToolText?.length) {
        accepted = [...(accepted ?? [])];
        const streamEnd = assistantText.trimEnd().length;
        const start = streamEnd - completedText.length;
        if (start >= segmentStart && assistantText.startsWith(completedText, start)) {
          const partStart = text.length + partIndex - completedText.length;
          for (const part of preToolText) {
            const relative = Math.max(0, part.offset - start);
            const visible = part.text.slice(Math.max(0, start - part.offset));
            if (visible && completedText.startsWith(visible, relative)) {
              accepted.push({ ...part, offset: partStart + relative, text: visible });
            }
          }
        }
      }
      preToolText = undefined;
      const finalMessageText = result.text || finalStreamedMessageText();
      const completedInterim = interim && completedText;
      const settled: CliOutput = {
        ...result,
        ...(keepStreamed && completedText ? { preservedToolSplit: true } : {}),
        ...(accepted?.length ? { preToolText: accepted } : {}),
        ...(resumeCheckpointId ? { resumeCheckpointId } : {}),
        ...(diagnosticUsage ? { diagnosticUsage } : {}),
      };
      if (!stoppedTurn || nextText) {
        settled.text = text;
        if (stoppedTurn) {
          delete settled.errorText;
          delete settled.terminalFailure;
        }
        if (textParts.length > 1 || output?.textParts || interim) {
          settled.textParts = textParts;
          const answers = output?.answerTextParts ?? [];
          if (
            completedInterim &&
            prepareAgentRunTerminalReply({ rawText: finalMessageText }).terminalReply
              .disposition === "visible"
          ) {
            settled.answerTextParts = [...answers, partIndex];
          } else if (answers.length) {
            settled.answerTextParts = answers;
          }
        }
        if (
          sawClaudeSyntheticNoResponse &&
          parsed.subtype === "success" &&
          !text &&
          toolTracker.pendingByIndex.size === 0 &&
          toolTracker.startedTools.size === 0 &&
          toolTracker.resultDeliveredIds.size === 0
        ) {
          settled.errorText = CLAUDE_SYNTHETIC_NO_RESPONSE_ERROR;
          settled.terminalFailure = { reason: "synthetic_no_response" };
        }
      }
      output = withCliRawFinalText(settled, finalMessageText);
      if (completedInterim) {
        params.onCompletedReply?.(completedInterim, partIndex);
      }
      // An interim result commits its segment. Rebase boundary state so later
      // text is judged on its own, while delta snapshots stay cumulative.
      resetReplySegment();
      return;
    }

    finalItemText = recordItemText(parsed, texts, finalItemText);

    const streamEvent = parsed.type === "stream_event";
    if (streamEvent && isRecord(parsed.event)) {
      const evt = parsed.event;
      // Tool-split turns stream as separate assistant messages. Mark the
      // boundary so accumulated text joins with a paragraph break instead of
      // gluing the pre-tool text to the next message's first delta.
      if (evt.type === "message_start") {
        const message = isRecord(evt.message) ? evt.message : undefined;
        beginClaudeMessage(typeof message?.id === "string" ? message.id : undefined);
      } else if (evt.type === "message_stop") {
        finishTaggedReasoningMessage();
      }
      const isToolUseBlockStart =
        evt.type === "content_block_start" &&
        isRecord(evt.content_block) &&
        isClaudeToolUseBlockType(evt.content_block.type);
      if (isToolUseBlockStart) {
        beginToolSegment();
      } else if (evt.type === "content_block_start" || evt.type === "message_stop") {
        flushPendingClaudeText("assistant");
      }
    }

    if (params.onThinkingDelta || params.onThinkingProgress) {
      dispatchClaudeCliThinking({
        backend,
        providerId,
        parsed,
        tracker: thinkingTracker,
        onThinkingDelta: params.onThinkingDelta,
        onThinkingProgress: params.onThinkingProgress,
      });
    }

    const delta = parseClaudeCliStreamingDelta({
      backend,
      providerId,
      parsed,
      previousText: currentClaudeMessageText,
    });
    if (delta) {
      currentClaudeMessageText += delta;
      if (claudeStreamJson) {
        // A snapshot's own text belongs to its native record; only stream deltas can be cut off.
        if (streamEvent) {
          pendingNativeText = pendingNativeText?.concat(delta);
        }
        routeTaggedReasoningDeltas(taggedReasoningRouter.push(delta));
        if (streamEvent) {
          return;
        }
      } else {
        emitClaudeVisibleText(delta);
      }
    }

    if (trackMissingText && nativeSource && currentClaudeMessageText) {
      if (nativeSource === currentClaudeMessageText) {
        coveredThrough = assistantText.length;
      } else {
        const start = Math.max(currentMessageStart, coveredThrough);
        if (assistantText.startsWith(nativeSource, start)) {
          coveredThrough = start + nativeSource.length;
        }
      }
    }

    if (trackTools) {
      if (geminiStreamJson && reportToolEvents) {
        dispatchGeminiCliStreamingToolEvent({
          backend,
          providerId,
          parsed,
          tracker: toolTracker,
          onToolUseStart: params.onToolUseStart,
          onToolResult: params.onToolResult,
        });
      }
      const onToolUseStart = (tool: Parameters<NonNullable<typeof params.onToolUseStart>>[0]) => {
        if (claudeStreamJson && assistant) {
          beginToolSegment();
        }
        // A snapshot can introduce a call and later text together. In that case the
        // current wire offset is not the call's boundary; don't claim it.
        const atToolBoundary =
          claudeStreamJson &&
          (!assistant || claudeSnapshotEndsAtTool(assistant.content, tool.toolCallId));
        if (atToolBoundary) {
          const offset = Math.max(coveredThrough, currentMessageStart);
          if (trackMissingText && offset < assistantText.length) {
            (preToolText ??= []).push({
              text: assistantText.slice(offset),
              offset,
              line: rawLines,
              timestamp: parseDateStringTimestampMs(parsed.timestamp) ?? Date.now(),
              messageId: currentClaudeMessageText ? currentClaudeMessageId : undefined,
            });
          }
          coveredThrough = assistantText.length;
          nativeReplies.startSegment();
        }
        const followsText =
          atToolBoundary &&
          !classifyClaudeCommentary &&
          !pendingMessageSeparator &&
          currentClaudeMessageText;
        params.onToolUseStart?.(followsText ? { ...tool, followsAssistantText: true } : tool);
      };
      dispatchClaudeCliStreamingToolEvent({
        backend,
        providerId,
        parsed,
        tracker: toolTracker,
        onToolUseStart,
        onToolInputDelta: params.onToolInputDelta,
        onToolResult: params.onToolResult,
      });
    }
    if (geminiStreamJson) {
      if (
        parsed.type === "message" &&
        parsed.role === "assistant" &&
        typeof parsed.content === "string" &&
        parsed.content
      ) {
        // Tool output before this text starts a new final-message segment so
        // pre-tool narration is never the final message.
        if (sawToolUseSinceText) {
          currentMessageStart = assistantText.length;
          sawToolUseSinceText = false;
        }
        appendAssistantText(parsed.content);
      } else if (parsed.type === "result" && parsed.status === "success") {
        output = withCliRawFinalText(
          { text: assistantText.trim(), sessionId, usage },
          finalStreamedMessageText(),
        );
      }
    }
  };

  const handleJsonlLine = (rawLine: string) => {
    if (parseErrorText) {
      return;
    }
    const line = rawLine.trim();
    if (!line && !claudeStreamJson) {
      return;
    }
    rawLines += 1;
    if (!claudeStreamJson && !accountOutput(0, true)) {
      return;
    }
    if (!line) {
      accountOutput(rawLine.length + 1);
      return;
    }
    if (handleCustomJsonlLine(line, rawLine)) {
      return;
    }
    const parsedRecords = decodeCliRecords(line);
    if (claudeStreamJson) {
      const record = parsedRecords.length === 1 ? parsedRecords[0] : undefined;
      const charge = chargeClaudeStreamJsonLine(record, rawLine);
      if (!accountOutput(charge.chars + 1, charge.countsFrame)) {
        return;
      }
    }
    for (const parsed of parsedRecords) {
      handleParsedRecord(parsed);
    }
  };

  return {
    push(chunk: string) {
      if (!chunk || parseErrorText || (!claudeStreamJson && !accountOutput(chunk.length))) {
        return;
      }
      if (
        !frameBoundedCliJsonlChunk(lineBuffer, chunk, (line) => {
          handleJsonlLine(line);
          return !parseErrorText;
        })
      ) {
        parseErrorText = streamJsonOutputLimitErrorText("line", outputLimits.maxPendingLineChars);
      }
    },
    finish() {
      try {
        if (parseErrorText) {
          return;
        }
        const tail = lineBuffer.pending;
        lineBuffer.pending = "";
        if (tail) {
          handleJsonlLine(tail);
        }
        finishTaggedReasoningMessage();
        flushPendingClaudeText("assistant");
      } finally {
        toolTracker.inputProgressById.clear();
      }
    },
    getErrorText() {
      return parseErrorText || null;
    },
    hasTerminalResult() {
      return sawTerminalResult;
    },
    getOutput: () =>
      resolveCliStreamOutput({
        params,
        output,
        parseErrorText,
        diagnosticUsage,
        pendingNativeText,
        texts,
        assistantText: assistantText.slice(nativeReplies.rejectedAt),
        afterRejection: nativeReplies.rejectedAt !== undefined,
        sessionId,
        usage,
        resumeCheckpointId,
        rawLines,
        sawCustomJsonlEvent,
        sawGeminiStructuredOutput,
        claudeStreamJson,
        finalStreamedMessageText,
      }),
  };
}
