import { safeParseJson } from "@openclaw/normalization-core";
import { parseDateStringTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { formatErrorMessage } from "../infra/errors.js";
import { prepareAgentRunTerminalReply } from "./agent-run-terminal-reply.js";
import { parseCliBackendEventsLine } from "./cli-output-backend-events.js";
import type {
  CliJsonlStreamingParserOptions,
  CliOutput,
  CliPreToolText,
  CliUsage,
} from "./cli-output-contracts.js";
import type { CliEventProjectionState, ThinkingTracker } from "./cli-output-events.js";
import {
  createLeadingTaggedReasoningRouter,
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
  createClaudeTaskResultFilter,
  isClaudeSyntheticNoResponse,
  isClaudeSubagentRecord,
  isClaudeToolUseBlockType,
  isGeminiStreamJsonDialect,
  parseClaudeCliJsonlResult,
  parseClaudeCliStreamingDelta,
  pickCliResumeCheckpointId,
  pickCliSessionId,
  preferGeminiCliStreamJsonError,
  readClaudeAttributedSubagentProgressId,
  readGeminiCliStreamJsonError,
  supportsCliJsonlToolEvents,
} from "./cli-output-records.js";
import { createClaudeReplyBoundary } from "./cli-output-reply-boundary.js";
import {
  appendCliResultText,
  omitCliPreToolText,
  recordItemText,
  withCliRawFinalText,
} from "./cli-output-results.js";
import {
  createClaudePostBudgetWatcher,
  createCliStreamJsonTurnBudget,
} from "./cli-output-stream-budget.js";
import {
  chargeClaudeStreamJsonLine,
  CLI_STREAM_JSON_OUTPUT_LIMITS,
  frameBoundedCliJsonlChunk,
  streamJsonOutputLimitErrorText,
} from "./cli-output-stream-limits.js";
import { resolveCliStreamOutput } from "./cli-output-stream-output.js";
import { createToolUseTracker } from "./cli-output-tool-tracker.js";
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
  let pendingNativeText: string | undefined;
  const nativeReplies = createClaudeNativeReplies(
    params,
    () => assistantText.length + pendingClaudeText.length,
  );
  const replyBoundary = createClaudeReplyBoundary();
  let coveredThrough = 0;
  let preToolText: CliPreToolText[] | undefined;
  let lastAnswerText: string | undefined;
  let flushedMessageStart = 0;
  let sessionId: string | undefined;
  let resumeCheckpointId: string | undefined;
  let usage: CliUsage | undefined;
  const outputLimits = CLI_STREAM_JSON_OUTPUT_LIMITS;
  const turnBudget = createCliStreamJsonTurnBudget(outputLimits);
  const usageObserver = createCliUsageObserver(params, turnBudget);
  let output: CliOutput | null = null;
  let parseErrorText = "";
  const texts: string[] = [];
  let finalItemText: string | undefined;
  let sawCustomJsonlEvent = false;
  let sawGeminiStructuredOutput = false;
  let terminalResultCount = 0;
  let sawClaudeSyntheticNoResponse = false;
  const toolTracker = createToolUseTracker();
  const acceptsTaskResult = createClaudeTaskResultFilter(turnBudget);
  const reportToolEvents = Boolean(params.onToolUseStart || params.onToolResult);
  const trackTools = claudeStreamJson || reportToolEvents || Boolean(params.onToolInputDelta);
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
      if (replyBoundary.boundaryPending()) {
        flushedMessageStart = assistantText.length;
      }
      replyBoundary.clearBoundary();
      appendAssistantText(text);
    } else {
      nativeReplies.flushCommentary(assistantText.length);
      if (text) {
        params.onCommentaryText?.(text);
      }
    }
  };

  const beginToolSegment = () => {
    replyBoundary.markToolUse();
    finalItemText = undefined;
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
    appendAssistantText(`${replyBoundary.settleText(assistantText, delta)}${delta}`);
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

  const markClaudeMessageBoundary = (messageId?: string) => {
    replyBoundary.beginMessage();
    finalItemText = undefined;
    currentClaudeMessageId = messageId;
    currentClaudeMessageText = "";
  };
  const beginClaudeMessage = (messageId?: string) => {
    finishTaggedReasoningMessage();
    taggedReasoningRouter = createLeadingTaggedReasoningRouter();
    currentTaggedReasoningText = "";
    markClaudeMessageBoundary(messageId);
  };
  // A stream delta can precede the first identified snapshot for the same
  // message, so the first id names the open message; a later new id begins one.
  const observeClaudeMessageId = (messageId: unknown, begin: (id: string) => void) => {
    if (typeof messageId !== "string" || !messageId || messageId === currentClaudeMessageId) {
      return;
    }
    if (currentClaudeMessageId === undefined) {
      currentClaudeMessageId = messageId;
    } else {
      begin(messageId);
    }
  };
  const finalStreamedMessageText = () =>
    finalItemText?.trim() ??
    (replyBoundary.boundaryPending()
      ? ""
      : assistantText.slice(Math.max(replyBoundary.finalMessageStart, flushedMessageStart)).trim());

  const observeSessionId = (parsed: Record<string, unknown>) => {
    const parsedSessionId = pickCliSessionId(parsed, backend);
    if (parsedSessionId && parsedSessionId !== sessionId) {
      sessionId = parsedSessionId;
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

  const handleCustomJsonlLine = (line: string, rawLine: string, account = true): boolean => {
    const lifecycle = cliOutputLifecycle.parseCliBackendLifecycleLine({
      line,
      backendId: providerId,
      backend,
      parse: params.parseJsonlLifecycleEvent,
      observe: params.onJsonlLine,
    });
    if (lifecycle) {
      if ("errorText" in lifecycle) {
        if (!turnBudget.exhausted) {
          parseErrorText = lifecycle.errorText;
        }
        return true;
      }
      if (claudeStreamJson && account && !turnBudget.exhausted) {
        turnBudget.chargeChars(rawLine.length + 1);
      }
      if (!turnBudget.exhausted) {
        for (const record of decodeCliRecords(line)) {
          observeSessionId(record);
        }
      }
      for (const event of lifecycle.events) {
        params.onCompaction?.(cliOutputLifecycle.projectCliBackendLifecycleEvent(event));
      }
      return true;
    }
    const parsed = parseCliBackendEventsLine({
      line,
      backendId: providerId,
      backend,
      parse: params.parseJsonlEvent,
    });
    if (!parsed) {
      return false;
    }
    if ("errorText" in parsed) {
      if (!turnBudget.exhausted) {
        parseErrorText = parsed.errorText;
      }
      return true;
    }
    if (claudeStreamJson && account && !turnBudget.exhausted) {
      turnBudget.chargeChars(rawLine.length + 1);
    }
    const { events } = parsed;
    for (const event of events) {
      if (turnBudget.exhausted && (event.kind !== "result" || terminalResultCount > 0)) {
        continue;
      }
      if (event.kind === "result") {
        terminalResultCount++;
      }
      const previousOutput = output;
      const previousUsage = usage;
      if (!claudeStreamJson && ["text", "thinking", "toolStart"].includes(event.kind)) {
        usage = usageObserver.observe({ type: "message" }, usage);
      }
      const state: CliEventProjectionState = {
        assistantText,
        customThinkingText,
        sessionId,
        usage,
        output,
        sawCustomJsonlEvent,
      };
      projectCliBackendEvent({
        ...params,
        onUsage: usageObserver.ownsCustomUsage() ? undefined : params.onUsage,
        event,
        state,
        texts,
        toolTracker,
      });
      ({ assistantText, customThinkingText, sessionId, usage, output, sawCustomJsonlEvent } =
        state);
      if (event.kind === "result") {
        usage = usageObserver.observeCustomResult(event.usage, previousUsage);
        if (output) {
          output = { ...output, usage };
        }
      }
      if (event.kind === "toolStart") {
        replyBoundary.startFinalMessageSegment(assistantText.length);
      } else if (event.kind === "result" && output && !output.errorText) {
        const prior = previousOutput?.rawFinalText ?? previousOutput?.text.trim();
        const finalText = event.text?.trim() || (prior ?? finalStreamedMessageText());
        output = withCliRawFinalText(output, finalText);
      }
    }
    return true;
  };

  const resetReplySegment = () => {
    nativeReplies.start(undefined);
    replyBoundary.rebase(assistantText.length);
  };

  const settleNativeBoundary = (stopHook: ReturnType<typeof nativeReplies.observe>) => {
    finishTaggedReasoningMessage();
    flushPendingClaudeText("assistant");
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
  };

  const processRecord = (parsed: Record<string, unknown>) => {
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
      terminalResultCount++;
    }
    let nativeSource: string | false = false;
    let nativeId: string | undefined;
    observeSessionId(parsed);
    usage = usageObserver.observe(parsed, usage);
    const assistant =
      parsed.type === "assistant" && isRecord(parsed.message) && !isClaudeSubagentRecord(parsed)
        ? parsed.message
        : undefined;
    if (assistant) {
      if (claudeStreamJson) {
        if (parsed.error === "authentication_failed" || parsed.error === "rate_limit") {
          params.onAssistantMessage?.(assistant);
          return;
        }
        observeClaudeMessageId(assistant.id, beginClaudeMessage);
      }
      nativeId = pickCliResumeCheckpointId({ backend, providerId, parsed });
      resumeCheckpointId = nativeId ?? resumeCheckpointId;
      nativeSource = nativeReplies.record(
        parsed,
        sessionId,
        nativeId,
        preToolText || output?.preToolText ? turnBudget.lines : undefined,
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
      if (parsed.type === "tool_use") {
        replyBoundary.markToolUseWithoutMessage();
      }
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
      settleNativeBoundary(stopHook);
    }

    const result = parseClaudeCliJsonlResult({
      backend,
      providerId,
      parsed,
      sessionId,
      usage,
      preserveTerminalFailure: params.captureWebSearch,
    });
    if (result) {
      pendingNativeText &&= "";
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
      const { candidate, keepStreamed, streamedText, segmentStart } =
        replyBoundary.resolveReplyText({
          assistantText,
          resultText: result.text,
          fallbackText: () => texts.join("\n").trim(),
        });
      const nextText =
        keepStreamed && params.omitPreToolText
          ? omitCliPreToolText(candidate, result.text.trim())
          : candidate;
      const { text, textParts, completedText, streamedTextParts } = appendCliResultText(
        output,
        nextText,
        !streamedText && candidate === lastAnswerText
          ? output?.streamedTextParts?.at(-1)
          : candidate,
      );
      if (completedText) {
        lastAnswerText = result.text.trim() || completedText;
      }
      const completedStreamedText = completedText && streamedTextParts.at(-1);
      const partIndex = textParts.length - 1;
      let accepted = output?.preToolText;
      if (completedStreamedText && preToolText?.length) {
        accepted = [...(accepted ?? [])];
        const streamEnd = assistantText.trimEnd().length;
        const start = streamEnd - completedStreamedText.length;
        if (start >= segmentStart && assistantText.startsWith(completedStreamedText, start)) {
          const partStart = streamedTextParts.join("\n\n").length - completedStreamedText.length;
          for (const part of preToolText) {
            const relative = Math.max(0, part.offset - start);
            const visible = part.text.slice(Math.max(0, start - part.offset));
            if (visible && completedStreamedText.startsWith(visible, relative)) {
              accepted.push({ ...part, offset: partStart + relative, text: visible });
            }
          }
        }
      }
      preToolText = undefined;
      const finalMessageText = result.text || finalStreamedMessageText();
      const coveredNativeReplies =
        params.onNativeReply && !interim && !stoppedTurn
          ? nativeReplies.coveredByResult(finalMessageText.trimEnd(), resumeCheckpointId)
          : undefined;
      const completedInterim = interim && completedText;
      const diagnosticUsage = usageObserver.diagnosticUsage();
      const settled: CliOutput = {
        ...result,
        ...(accepted?.length ? { preToolText: accepted } : {}),
        ...(params.omitPreToolText ? { streamedTextParts } : {}),
        ...(coveredNativeReplies && { coveredNativeReplies }),
        ...(resumeCheckpointId ? { resumeCheckpointId } : {}),
        ...(diagnosticUsage ? { diagnosticUsage } : {}),
      };
      if (!stoppedTurn || nextText) {
        settled.text = text;
        if (stoppedTurn && !params.captureWebSearch) {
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
      resetReplySegment();
      return;
    }

    finalItemText = recordItemText(parsed, texts, finalItemText);

    const streamEvent = parsed.type === "stream_event";
    if (streamEvent && isRecord(parsed.event)) {
      const evt = parsed.event;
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
      const previousEnd = coveredThrough;
      if (nativeSource === currentClaudeMessageText) {
        coveredThrough = assistantText.length;
      } else {
        const start = Math.max(replyBoundary.finalMessageStart, coveredThrough);
        if (assistantText.startsWith(nativeSource, start)) {
          coveredThrough = start + nativeSource.length;
        }
      }
      // The native row can arrive before its stop reason, including before a tool call.
      if (nativeId && sessionId && coveredThrough > previousEnd) {
        params.onNativeReplyStreamed?.(nativeId, sessionId, coveredThrough);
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
        const atToolBoundary =
          claudeStreamJson &&
          (!assistant || claudeSnapshotEndsAtTool(assistant.content, tool.toolCallId));
        if (atToolBoundary) {
          const offset = Math.max(coveredThrough, replyBoundary.finalMessageStart);
          if (trackMissingText && offset < assistantText.length) {
            (preToolText ??= []).push({
              text: assistantText.slice(offset),
              offset,
              line: turnBudget.lines,
              tainted: params.turnTaint?.observed,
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
          !replyBoundary.messageBoundaryPending() &&
          currentClaudeMessageText;
        params.onToolUseStart?.(followsText ? { ...tool, followsAssistantText: true } : tool);
      };
      dispatchClaudeCliStreamingToolEvent({
        captureWebSearch: params.captureWebSearch,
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
        replyBoundary.startFinalMessageSegmentAfterToolUse(assistantText.length);
        appendAssistantText(parsed.content);
      } else if (parsed.type === "result" && parsed.status === "success") {
        output = withCliRawFinalText(
          { text: assistantText.trim(), sessionId, usage },
          finalStreamedMessageText(),
        );
      }
    }
  };

  const handlePostBudgetRecord = createClaudePostBudgetWatcher({
    ...params,
    tracker: toolTracker,
    hasTerminalResult: () => terminalResultCount > 0,
    onResultRecord: processRecord,
    onNonTerminalRecord: (record) => {
      observeSessionId(record);
      usage = usageObserver.observe(record, usage);
      const stopHook = nativeReplies.observe(record);
      if (stopHook) {
        settleNativeBoundary(stopHook);
      }
    },
    // Nothing is assembled past the budget, so no tagged reasoning is flushed.
    boundaries: {
      onMessageStart: markClaudeMessageBoundary,
      onAssistantMessageId: (id) => observeClaudeMessageId(id, markClaudeMessageBoundary),
      onToolUse: beginToolSegment,
      onText: (record) => {
        // Diffed against the text assembled before the budget, which never grows.
        const delta = parseClaudeCliStreamingDelta({
          backend: params.backend,
          providerId: params.providerId,
          parsed: record,
          previousText: currentClaudeMessageText,
        });
        if (delta) {
          // With a commentary consumer pre-tool text is commentary, never reply.
          replyBoundary.dropText(assistantText, delta, !classifyClaudeCommentary);
        }
      },
    },
  });

  const handleParsedRecord = (record: Record<string, unknown>) => {
    if (turnBudget.exhausted) {
      handlePostBudgetRecord(record);
    } else {
      processRecord(record);
    }
  };

  const chargeClaudeRecord = (record: Record<string, unknown> | undefined, rawLine: string) => {
    if (!turnBudget.exhausted) {
      const charge = chargeClaudeStreamJsonLine(record, rawLine);
      if (!charge.countsFrame || turnBudget.chargeLine()) {
        turnBudget.chargeChars(charge.chars + 1);
      }
      return turnBudget.exhausted ? undefined : (charge.normalizedLine ?? rawLine);
    }
    return undefined;
  };

  const handleJsonlLine = (rawLine: string) => {
    if (parseErrorText) {
      return undefined;
    }
    const line = rawLine.trim();
    if (!line && !claudeStreamJson) {
      return undefined;
    }
    if (!turnBudget.observeLine(claudeStreamJson)) {
      parseErrorText = turnBudget.errorText(false);
      return undefined;
    }
    if (!line) {
      turnBudget.chargeChars(rawLine.length + 1);
      return undefined;
    }
    const customArrayFrame =
      claudeStreamJson && line.startsWith("[") && Array.isArray(safeParseJson(line));
    const decodedRecords = claudeStreamJson ? decodeCliRecords(line) : undefined;
    if (customArrayFrame && decodedRecords) {
      const accepted = decodedRecords.filter(acceptsTaskResult);
      if (accepted.length === decodedRecords.length && handleCustomJsonlLine(line, rawLine)) {
        return undefined;
      }
      chargeClaudeRecord(undefined, rawLine);
      for (const parsed of accepted) {
        if (parseErrorText) {
          break;
        }
        handleParsedRecord(parsed);
      }
      return undefined;
    }
    if (decodedRecords && decodedRecords.length > 1) {
      chargeClaudeRecord(undefined, rawLine);
      for (const parsed of decodedRecords) {
        if (parseErrorText) {
          break;
        }
        if (!acceptsTaskResult(parsed)) {
          continue;
        }
        const fragment = JSON.stringify(parsed);
        if (!handleCustomJsonlLine(fragment, fragment, false)) {
          handleParsedRecord(parsed);
        }
      }
      return undefined;
    }
    const acceptedRecords = decodedRecords?.filter(acceptsTaskResult);
    if (
      acceptedRecords?.length === decodedRecords?.length &&
      handleCustomJsonlLine(line, rawLine)
    ) {
      return undefined;
    }
    const parsedRecords = acceptedRecords ?? decodeCliRecords(line);
    let diagnosticLine: string | undefined = rawLine;
    if (claudeStreamJson) {
      const record = parsedRecords.length === 1 ? parsedRecords[0] : undefined;
      diagnosticLine = chargeClaudeRecord(record, rawLine);
      if (!record) {
        return undefined;
      }
    }
    for (const parsed of parsedRecords) {
      handleParsedRecord(parsed);
    }
    return diagnosticLine;
  };

  return {
    push(chunk: string) {
      if (!chunk || parseErrorText) {
        return;
      }
      if (!claudeStreamJson && !turnBudget.chargeChars(chunk.length)) {
        parseErrorText = turnBudget.errorText(false);
        lineBuffer.pending = "";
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
    pushRecord: claudeStreamJson ? handleJsonlLine : undefined,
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
      return parseErrorText || turnBudget.errorText(terminalResultCount > 0) || null;
    },
    getOutputTruncationText() {
      return turnBudget.truncationText(terminalResultCount > 0);
    },
    getUnrecoverableErrorText() {
      return parseErrorText || null;
    },
    getDiagnosticUsage: usageObserver.diagnosticUsage,
    getTerminalResultCount: () => terminalResultCount,
    hasTerminalResult() {
      return terminalResultCount > 0;
    },
    getOutput: () =>
      resolveCliStreamOutput({
        params,
        output,
        parseErrorText: parseErrorText || turnBudget.errorText(terminalResultCount > 0),
        diagnosticUsage: usageObserver.diagnosticUsage(),
        pendingNativeText,
        texts,
        assistantText: assistantText.slice(nativeReplies.rejectedAt),
        afterRejection: nativeReplies.rejectedAt !== undefined,
        sessionId,
        usage,
        resumeCheckpointId,
        rawLines: turnBudget.lines,
        sawCustomJsonlEvent,
        sawGeminiStructuredOutput,
        claudeStreamJson,
        finalStreamedMessageText,
      }),
  };
}
