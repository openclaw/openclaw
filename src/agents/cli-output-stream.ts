import { safeParseJson } from "@openclaw/normalization-core";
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
  createClaudeTaskResultFilter,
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
import {
  appendCliResultText,
  omitCliPreToolText,
  recordItemText,
  withCliRawFinalText,
} from "./cli-output-results.js";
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
  const commentaryMedia: string[] = [];
  let currentClaudeMessageId: string | undefined;
  let currentClaudeMessageText = "";
  let pendingNativeText: string | undefined;
  const resultNativeIds = new Set<string>();
  const nativeReplies = createClaudeNativeReplies(
    {
      onNativeReply: params.onNativeReply,
      onNativeReplyPhase: params.onNativeReplyPhase,
      onNativeReplyRejected(id) {
        resultNativeIds.delete(id);
        params.onNativeReplyRejected?.(id);
      },
    },
    () => assistantText.length + pendingClaudeText.length,
  );
  let pendingMessageSeparator = false;
  let currentMessageStart = 0;
  let coveredThrough = 0;
  let preToolText: CliPreToolText[] | undefined;
  let lastAnswerText: string | undefined;
  const answerInputs = new Map<string, Set<string>>();
  let segmentStart = 0;
  let preserveFrom = 0;
  let flushedMessageStart = 0;
  let sawToolUseSinceText = false;
  let currentMessageHadToolUse = false;
  let previousMessageHadToolUse = false;
  let sessionId: string | undefined;
  let resumeCheckpointId: string | undefined;
  let usage: CliUsage | undefined;
  const usageObserver = createCliUsageObserver(params);
  let output: CliOutput | null = null;
  let parseErrorText = "";
  let rawChars = 0;
  let rawLines = 0;
  let countedFrames = 0;
  const texts: string[] = [];
  let finalItemText: string | undefined;
  let sawCustomJsonlEvent = false;
  let sawGeminiStructuredOutput = false;
  let terminalResultCount = 0;
  let sawClaudeSyntheticNoResponse = false;
  const toolTracker = createToolUseTracker();
  const acceptsTaskResult = createClaudeTaskResultFilter();
  const reportToolEvents = Boolean(params.onToolUseStart || params.onToolResult);
  const trackTools = claudeStreamJson || reportToolEvents || Boolean(params.onToolInputDelta);
  const outputLimits = CLI_STREAM_JSON_OUTPUT_LIMITS;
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
      if (pendingMessageSeparator || sawToolUseSinceText) {
        flushedMessageStart = assistantText.length;
      }
      pendingMessageSeparator = false;
      sawToolUseSinceText = false;
      appendAssistantText(text);
    } else {
      nativeReplies.flushCommentary(assistantText.length);
      if (text) {
        const media = omitCliPreToolText(text, "", {});
        if (media) {
          commentaryMedia.push(media);
        }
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
    let separator = "";
    if (assistantText && (pendingMessageSeparator || sawToolUseSinceText)) {
      separator = missingMessageBoundarySeparator(assistantText, delta);
      currentMessageStart = assistantText.length + separator.length;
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
    if (claudeStreamJson && account && !accountOutput(rawLine.length + 1)) {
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
        currentMessageStart = assistantText.length;
      } else if (event.kind === "result" && output && !output.errorText) {
        const prior = previousOutput?.rawFinalText ?? previousOutput?.text.trim();
        const finalText = event.text?.trim() || (prior ?? finalStreamedMessageText());
        output = withCliRawFinalText(output, finalText);
      }
    }
    return true;
  };

  const resetReplySegment = (keepResponse = false) => {
    if (keepResponse) {
      nativeReplies.startSegment();
    } else {
      nativeReplies.start(undefined);
    }
    commentaryMedia.length = 0;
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
        const messageId = typeof assistant.id === "string" ? assistant.id : undefined;
        if (messageId && currentClaudeMessageId && messageId !== currentClaudeMessageId) {
          beginClaudeMessage(messageId);
        }
        currentClaudeMessageId ??= messageId;
      }
      nativeId = pickCliResumeCheckpointId({ backend, providerId, parsed });
      resumeCheckpointId = nativeId ?? resumeCheckpointId;
      nativeSource = nativeReplies.record(
        parsed,
        sessionId,
        nativeId,
        preToolText || output?.preToolText ? rawLines : undefined,
      );
      if (nativeSource) {
        if (nativeId) {
          resultNativeIds.add(nativeId);
        }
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
      resetReplySegment(stopHook === "boundary");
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
      const streamedText = assistantText.slice(segmentStart).trim();
      const preservedCandidate = assistantText.slice(preserveFrom).trim();
      const keepStreamed = preferStreamedClaudeTextOverResult({
        streamedText: preservedCandidate,
        finalMessageText: assistantText.slice(currentMessageStart).trim(),
        resultText: result.text.trim(),
      });
      const candidate = (
        keepStreamed ? preservedCandidate : result.text || streamedText || texts.join("\n").trim()
      ).trim();
      const taskResult = isRecord(parsed.origin) && parsed.origin.kind === "task-notification";
      const inputs =
        taskResult && Array.isArray(parsed.openclaw_answered_input_uuids)
          ? parsed.openclaw_answered_input_uuids.filter(
              (id): id is string => typeof id === "string" && id.length > 0,
            )
          : [];
      const taskNotification = taskResult && !inputs.length;
      const finalMessageText = result.text || finalStreamedMessageText();
      const answer = finalMessageText.trim() || candidate;
      const acceptedInputs = inputs.length ? answerInputs.get(answer) : undefined;
      const replay = acceptedInputs && inputs.every((id) => acceptedInputs.has(id));
      const taskText =
        taskNotification || replay
          ? prepareAgentRunTerminalReply({
              rawText: finalMessageText,
            }).text.trim()
          : "";
      const taskEcho = replay || (taskText && params.isDeliveredTaskEcho?.(taskText));
      const suppress = replay || (interim && taskEcho);
      const echoMedia =
        taskEcho && (keepStreamed || commentaryMedia.length)
          ? omitCliPreToolText(
              [...commentaryMedia, keepStreamed ? candidate : result.text.trim()].join("\n"),
              result.text.trim(),
              { isDeliveredMedia: params.isDeliveredTaskMedia },
            )
          : undefined;
      const terminalEchoMedia = !interim && taskNotification ? echoMedia : undefined;
      const nextText = suppress
        ? (echoMedia ?? "")
        : keepStreamed && params.omitPreToolText
          ? omitCliPreToolText(candidate, result.text.trim())
          : candidate;
      const narration =
        interim && taskEcho && keepStreamed
          ? preToolText?.map((note) =>
              Object.assign({}, note, { beforePart: output?.textParts?.length ?? 0 }),
            )
          : undefined;
      const taskEchoes =
        taskEcho && (resultNativeIds.size || narration?.length)
          ? [
              ...(output?.taskEchoes ?? []),
              {
                text: taskText,
                nativeIds: [...resultNativeIds],
                ...(replay && { replay: true as const }),
                narration,
              },
            ]
          : output?.taskEchoes;
      const { text, textParts, completedText, streamedTextParts } = appendCliResultText(
        output,
        nextText,
        !acceptedInputs && !streamedText && candidate === lastAnswerText
          ? output?.streamedTextParts?.at(-1)
          : candidate,
        Boolean(acceptedInputs),
      );
      if (completedText) {
        if (inputs.length) {
          const ids = acceptedInputs ?? new Set<string>();
          for (const id of inputs) {
            ids.add(id);
          }
          answerInputs.set(answer, ids);
        }
        lastAnswerText = result.text.trim() || completedText;
      }
      const completedStreamedText = completedText && streamedTextParts.at(-1);
      const partIndex = textParts.length - 1;
      let accepted = output?.preToolText;
      if (!suppress && completedStreamedText && preToolText?.length) {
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
      const coveredNativeReplies =
        params.onNativeReply && !interim && !stoppedTurn
          ? nativeReplies.coveredByResult(finalMessageText.trimEnd(), resumeCheckpointId)
          : undefined;
      const completedInterim = interim && completedText;
      const resultOnlyClose =
        !interim &&
        !nativeReplies.hasResponseText &&
        (output?.answerNativeIds !== undefined || resultNativeIds.size > 0);
      const diagnosticUsage = usageObserver.diagnosticUsage();
      const settled: CliOutput = {
        ...result,
        ...(taskEchoes && { taskEchoes }),
        ...(terminalEchoMedia !== undefined && { terminalEchoMedia }),
        ...(!interim && replay && { terminalReplayText: finalMessageText }),
        ...(resultOnlyClose && { resultOnlyClose: true as const }),
        ...(output?.taskNotificationParts && {
          taskNotificationParts: output.taskNotificationParts,
        }),
        ...(!interim && taskNotification && taskEcho !== false
          ? { taskNotificationClose: true as const }
          : {}),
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
          const answers = output?.answerNativeIds;
          if (
            (completedInterim || (replay && completedText)) &&
            prepareAgentRunTerminalReply({ rawText: finalMessageText }).terminalReply
              .disposition === "visible"
          ) {
            settled.answerNativeIds = {
              ...answers,
              [partIndex]: suppress ? [] : [...resultNativeIds],
            };
            if (!suppress && taskNotification && taskEcho !== false) {
              settled.taskNotificationParts = [...(output?.taskNotificationParts ?? []), partIndex];
            }
          } else if (answers) {
            settled.answerNativeIds = answers;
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
      output = withCliRawFinalText(settled, replay ? "" : finalMessageText);
      if (completedInterim) {
        params.onCompletedReply?.(completedInterim, partIndex);
      }
      resultNativeIds.clear();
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
        const start = Math.max(currentMessageStart, coveredThrough);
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
          const offset = Math.max(coveredThrough, currentMessageStart);
          if (trackMissingText && offset < assistantText.length) {
            (preToolText ??= []).push({
              text: assistantText.slice(offset),
              offset,
              line: rawLines,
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
          !pendingMessageSeparator &&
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
      return undefined;
    }
    const line = rawLine.trim();
    if (!line && !claudeStreamJson) {
      return undefined;
    }
    rawLines += 1;
    if (!claudeStreamJson && !accountOutput(0, true)) {
      return undefined;
    }
    if (!line) {
      accountOutput(rawLine.length + 1);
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
      const charge = chargeClaudeStreamJsonLine(undefined, rawLine);
      if (!accountOutput(charge.chars + 1, charge.countsFrame)) {
        return undefined;
      }
      for (const parsed of accepted) {
        if (parseErrorText) {
          break;
        }
        handleParsedRecord(parsed);
      }
      return undefined;
    }
    if (decodedRecords && decodedRecords.length > 1) {
      const charge = chargeClaudeStreamJsonLine(undefined, rawLine);
      if (!accountOutput(charge.chars + 1, charge.countsFrame)) {
        return undefined;
      }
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
    let diagnosticLine = rawLine;
    if (claudeStreamJson) {
      const record = parsedRecords.length === 1 ? parsedRecords[0] : undefined;
      const charge = chargeClaudeStreamJsonLine(record, rawLine);
      if (!accountOutput(charge.chars + 1, charge.countsFrame) || !record) {
        return undefined;
      }
      diagnosticLine = charge.normalizedLine ?? rawLine;
    }
    for (const parsed of parsedRecords) {
      handleParsedRecord(parsed);
    }
    return diagnosticLine;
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
        parseErrorText,
        diagnosticUsage: usageObserver.diagnosticUsage(),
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
