import { isResponsesOutputLimitToolCallError } from "@openclaw/ai/diagnostics";
import {
  resolvePostToolReply,
  splitReplyDisplayContent,
  hasFinalAnswerAfterToolCalls,
  hasUnphasedAnswerBesideCommentary,
  isUnphasedText,
  prepareSystemPrompt,
  providerRequestObservation,
  restoreSplitResponses,
} from "@openclaw/ai/internal/shared";
import { createEmptyTransportUsage } from "@openclaw/ai/transports";
import {
  appendTextDeltaToAssistantMessage,
  DEGENERATE_OUTPUT_ERROR_CODE,
  isPendingSplitAnswer,
  PROVIDER_FAILURE_WITH_OUTPUT_ERROR_CODE,
  REPETITIVE_OUTPUT_ERROR_CODE,
} from "@openclaw/llm-core";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  Context,
  TextContent,
  ToolResultMessage,
} from "@openclaw/llm-core";
import { AssistantRepetitionGuard } from "./assistant-repetition-guard.js";
import { REPETITIVE_OUTPUT_ERROR_MESSAGE } from "./errors.js";
import { convertToLlm } from "./harness/messages.js";
import { uuidv7 } from "./harness/session/uuid.js";
import {
  copyInternalToolResultState,
  type ObservedToolResultContentSource,
} from "./internal-hooks.js";
import { trailingWhitespaceRun } from "./repetition-guard.js";
import {
  type AgentCoreStreamRuntimeDeps,
  resolveAgentCoreStreamFn,
  runAgentCoreStream,
} from "./runtime-deps.js";
import { createStreamSteering } from "./stream-steering.js";
import { hasTerminalToolOutput, mergeToolExecutionFailure } from "./tool-batch-completion.js";
import type { FinalizedToolCallOutcome } from "./tool-call-outcome.js";
import { resolveAgentAssistantTurnId } from "./tool-execution-context.js";
import {
  toolRepeatGuidanceId,
  mayBlockNextToolCall,
  mayBlockPendingToolCalls,
  type ToolRepeatVerdict,
} from "./tool-repeat-guard.js";
import { createFailureMessage } from "./turn-interruption.js";
import { withToolResultContentSource } from "./turn-taint.js";
import type {
  AgentContext,
  AgentEvent,
  AgentLoopConfig,
  AgentMessage,
  AgentToolCall,
  AgentToolResult,
  StreamFn,
} from "./types.js";

export type AgentEventSink = (event: AgentEvent) => Promise<void> | void;

export type AsyncToolBatchScheduling = {
  onRepeatDecision?: (blocked: boolean) => Promise<void> | void;
  waitForPrevious: () => Promise<void>;
  onParallelStarted: () => void;
  onTerminalLoop: () => void;
  hasUnobservedAsyncToolResults: boolean;
};

export type ExecutedToolCallBatch = {
  messages: ToolResultMessage[];
  terminalToolCallIds: string[];
  steeringMessages: AgentMessage[];
  terminate: boolean;
  repeatStop?: ToolRepeatVerdict;
  fatal?: { error: unknown };
};

const DEGENERATE_WHITESPACE_RUN_CHARS = 1024;
const DEGENERATE_OUTPUT_ERROR_MESSAGE =
  "Tool-call argument stream exceeded the consecutive whitespace limit";

function removeNonExecutableToolCalls(message: AssistantMessage): AssistantMessage {
  if (message.stopReason === "toolUse") {
    return message;
  }
  const failed = message.stopReason === "aborted" || message.stopReason === "error";
  const content = message.content.filter(
    (item) => item.type !== "toolCall" || (!failed && item.async),
  );
  return content.length === message.content.length ? message : { ...message, content };
}

function ensureToolTurnIdentity(message: AssistantMessage): AssistantMessage {
  const executable =
    message.stopReason === "toolUse" ||
    ((message.stopReason === "stop" || message.stopReason === "length") &&
      message.content.some((item) => item.type === "toolCall" && item.async));
  if (!executable || message.responseId?.trim() || message.turnId?.trim()) {
    return message;
  }
  return { ...message, turnId: uuidv7() };
}

export function emitToolExecutionStart(
  batch: { emit: AgentEventSink },
  toolCall: AgentToolCall,
  hideFromChannelProgress: boolean,
): ReturnType<AgentEventSink> {
  return batch.emit({
    type: "tool_execution_start",
    toolCallId: toolCall.id,
    toolName: toolCall.name,
    args: toolCall.arguments,
    ...(hideFromChannelProgress ? { hideFromChannelProgress: true } : {}),
  });
}

export function emitToolExecutionEnd(
  finalized: FinalizedToolCallOutcome,
  batch: { emit: AgentEventSink; assistantMessage: AssistantMessage },
): ReturnType<AgentEventSink> {
  const assistantTurnId = resolveAgentAssistantTurnId(batch.assistantMessage);
  return batch.emit({
    type: "tool_execution_end",
    toolCallId: finalized.toolCall.id,
    ...(assistantTurnId ? { assistantTurnId } : {}),
    toolName: finalized.toolCall.name,
    result: finalized.result,
    isError: finalized.isError,
    executionStarted: finalized.executionStarted,
    ...(finalized.errorKind ? { errorKind: finalized.errorKind } : {}),
    ...(finalized.hideFromChannelProgress === true ? { hideFromChannelProgress: true } : {}),
  });
}

export async function emitToolResultMessage(
  finalized: {
    toolCall: AgentToolCall;
    result: AgentToolResult<unknown>;
    isError: boolean;
    resultContentSource?: ObservedToolResultContentSource;
  },
  emit: AgentEventSink | undefined,
  recoveryPending?: boolean,
): Promise<ToolResultMessage> {
  const message = copyInternalToolResultState(
    finalized.result,
    withToolResultContentSource(
      {
        role: "toolResult",
        toolCallId: finalized.toolCall.id,
        toolName: finalized.toolCall.name,
        ...(recoveryPending === undefined ? {} : { openclawRecoveryPending: recoveryPending }),
        content: finalized.result.content ?? [],
        details: finalized.result.details,
        isError: finalized.isError,
        timestamp: Date.now(),
      },
      finalized.resultContentSource,
    ),
  );
  return emit ? publishToolResultMessage(message, emit) : message;
}

export async function publishToolResultMessage(message: ToolResultMessage, emit: AgentEventSink) {
  await emit({ type: "message_start", message });
  const event = { type: "message_end" as const, message };
  await emit(event);
  return event.message;
}

export async function settleFailedAnswer(
  commit: ((answer: AssistantMessage) => Promise<AssistantMessage>) | undefined,
  message: AssistantMessage,
  error: unknown,
): Promise<void> {
  if (!commit) {
    return;
  }
  try {
    await commit({ ...message, content: [], stopReason: "error", endTurn: false });
  } catch (commitError) {
    throw mergeToolExecutionFailure({ error }, commitError).error;
  }
}

function providerReplay(messages: AgentMessage[]): AgentMessage[] {
  if (
    !messages.some(
      (message) =>
        (message.role === "assistant" && message.openclawSplitAnswer) ||
        toolRepeatGuidanceId(message),
    )
  ) {
    return messages;
  }
  const replay: AgentMessage[] = [];
  const response: Context["messages"] = [];
  const flush = () => {
    if (!response.length) {
      return;
    }
    for (const message of restoreSplitResponses(response)) {
      replay.push(message);
    }
    response.length = 0;
  };
  for (const message of messages) {
    if (message.role === "assistant" || message.role === "toolResult") {
      response.push(message);
    } else {
      flush();
      replay.push(
        toolRepeatGuidanceId(message) ? (convertToLlm([message])[0] ?? message) : message,
      );
    }
  }
  flush();
  return replay;
}

export async function streamAgentResponse(
  context: AgentContext,
  config: AgentLoopConfig,
  signal: AbortSignal | undefined,
  emit: AgentEventSink,
  newMessages: AgentMessage[],
  executeAsyncTools: (
    message: AssistantMessage,
    calls: AgentToolCall[],
    signal: AbortSignal,
    emit: AgentEventSink,
    scheduling: AsyncToolBatchScheduling,
  ) => Promise<ExecutedToolCallBatch>,
  prepareAssistantMessage: (message: AssistantMessage) => AssistantMessage,
  streamFn?: StreamFn,
  runtime?: AgentCoreStreamRuntimeDeps,
): Promise<{
  message: AssistantMessage;
  executedIds: Set<string>;
  batches: ExecutedToolCallBatch[];
  continuationRequired: boolean;
  commitAnswer?: (answer: AssistantMessage) => Promise<AssistantMessage>;
}> {
  const sourceMessages = providerReplay([...context.messages]);
  const convertMessages = async (messages: AgentMessage[], projectionSignal = signal) => {
    const transformed = config.transformContext
      ? await config.transformContext(messages, projectionSignal)
      : messages;
    const converted = await config.convertToLlm(
      transformed.map<AgentMessage>((message) => {
        if (message.role !== "custom" || message.customType !== "openclaw:turn-aborted") {
          return message;
        }
        return {
          role: "user",
          content:
            typeof message.content === "string"
              ? [{ type: "text", text: message.content }]
              : message.content,
          timestamp: message.timestamp,
        };
      }),
    );
    const updates = new Map<number, Extract<AgentMessage, { role: "user" }>[]>();
    for (const message of messages) {
      if (
        message.role === "user" &&
        message.operatorMessage?.turnScoped &&
        message.runtimeContext
      ) {
        const group = updates.get(message.timestamp) ?? [];
        group.push(message);
        updates.set(message.timestamp, group);
      }
    }
    if (!updates.size) {
      return converted;
    }
    const updateContent = (content: Extract<AgentMessage, { role: "user" }>["content"]) =>
      Array.isArray(content) && content.every((block) => block.type === "text")
        ? content.map((block) => block.text).join("")
        : content;
    let restored: Context["messages"] | undefined;
    for (const [index, row] of converted.entries()) {
      if (row.role !== "user" || (row.operatorMessage && row.runtimeContext)) {
        continue;
      }
      const candidates = updates.get(row.timestamp);
      if (!candidates) {
        continue;
      }
      const content = updateContent(row.content);
      const original = candidates.find((candidate) => updateContent(candidate.content) === content);
      if (original) {
        restored ??= converted.slice();
        restored[index] = {
          ...row,
          operatorMessage: original.operatorMessage,
          runtimeContext: original.runtimeContext,
        };
      }
    }
    return restored ?? converted;
  };
  const llmMessages = await convertMessages(sourceMessages);
  let requestPrefix: string | undefined;

  context.preparedSystemPrompt = prepareSystemPrompt(
    context.systemPrompt,
    context.preparedSystemPrompt,
  );
  const llmContext: Context = {
    systemPrompt: context.systemPrompt,
    preparedSystemPrompt: context.preparedSystemPrompt,
    messages: llmMessages,
    tools: context.tools,
  };

  const streamFunction = resolveAgentCoreStreamFn(runtime, streamFn);

  const resolvedApiKey =
    (config.getApiKey ? await config.getApiKey(config.model.provider) : undefined) || config.apiKey;

  const executionAbort = new AbortController();
  const executionSignal = signal
    ? AbortSignal.any([signal, executionAbort.signal])
    : executionAbort.signal;
  const modelAbort = new AbortController();
  const requestSignal = AbortSignal.any([executionSignal, modelAbort.signal]);
  let toolRepeatStopped = false;
  const onTerminalLoop = () => {
    toolRepeatStopped = true;
    modelAbort.abort(new Error("Tool batch terminated"));
  };
  const abortFailedResponse = (message?: AssistantMessage) => {
    if (
      message &&
      !toolRepeatStopped &&
      (message.stopReason === "error" || message.stopReason === "aborted") &&
      message.errorCode !== REPETITIVE_OUTPUT_ERROR_CODE &&
      !isResponsesOutputLimitToolCallError(message)
    ) {
      executionAbort.abort(new Error(message.errorMessage ?? "Model response interrupted"));
    }
  };
  const steering = createStreamSteering(config, executionSignal, async (pending) => {
    requestPrefix ??= JSON.stringify(llmMessages);
    const projected = await convertMessages([...sourceMessages, ...pending], executionSignal);
    if (JSON.stringify(projected.slice(0, llmMessages.length)) !== requestPrefix) {
      return [];
    }
    return projected.slice(llmMessages.length);
  });
  const executedIds = new Set<string>();
  let admittedCalls: Map<number, AgentToolCall> | undefined;
  const pending = (id: string) => !executedIds.has(id);
  const batches: ExecutedToolCallBatch[] = [];
  let executions = Promise.resolve();
  let admissions = Promise.resolve();
  let executionFailure: { error: unknown } | undefined;
  const emitToolEvent: AgentEventSink = async (event) => {
    if (event.type !== "message_end" || event.message.role !== "toolResult") {
      await emit(event);
      return;
    }
    const message = event.message;
    const contextIndex = context.messages.push(message) - 1;
    const newIndex = newMessages.push(message) - 1;
    try {
      await emit(event);
    } finally {
      if (event.message !== message && event.message.role === "toolResult") {
        if (context.messages[contextIndex] === message) {
          context.messages[contextIndex] = event.message;
        }
        if (newMessages[newIndex] === message) {
          newMessages[newIndex] = event.message;
        }
      }
    }
  };
  const recoveryEnabled =
    Boolean(config.toolRepeatRecoveryAttempts) && config.toolRepeatGuard !== false;
  const recovering = recoveryEnabled && Boolean(config.toolRepeatState?.recovery);
  const canRecoverToolCalls =
    recovering ||
    (recoveryEnabled && Boolean(llmContext.tools?.length || config.resolveDeferredTool));
  const hasHeldLead = (content: AssistantMessage["content"]) => {
    if (!canRecoverToolCalls) {
      return false;
    }
    const lastCall = content.findLastIndex((block) => block.type === "toolCall");
    for (let i = 0; i < lastCall; i++) {
      if (content[i]?.type === "text") {
        return true;
      }
    }
    return false;
  };
  let classifiedContentCount = 0;
  let responseHasDenial = false;
  let pendingHold: boolean | undefined =
    recoveryEnabled && mayBlockNextToolCall(config.toolRepeatState) ? true : undefined;
  let unfinishedCalls: Set<number> | undefined;
  const shouldHoldForSettlement = (
    content: AssistantMessage["content"],
    unfinished?: ReadonlySet<number>,
  ) =>
    recoveryEnabled &&
    (responseHasDenial ||
      mayBlockPendingToolCalls(config, context.tools, content, classifiedContentCount, unfinished));
  let repeatDecision: Promise<void> | undefined;
  const enqueueTools = (message: AssistantMessage, offset?: number) => {
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      return;
    }
    const calls: AgentToolCall[] = [];
    for (const [index, item] of message.content.entries()) {
      if (
        item.type !== "toolCall" ||
        !pending(item.id) ||
        (message.stopReason !== "toolUse" && item.async !== true)
      ) {
        continue;
      }
      calls.push(item);
      if (offset !== undefined) {
        (admittedCalls ??= new Map()).set(offset + index, item);
      }
    }
    if (calls.length === 0) {
      return;
    }
    const hasUnobservedAsyncToolResults = executedIds.size > 0;
    for (const call of calls) {
      executedIds.add(call.id);
    }
    const previousExecutions = executions;
    const previousAdmission = admissions;
    const previousDecision = repeatDecision ?? previousAdmission;
    const decision = recoveryEnabled ? Promise.withResolvers<void>() : undefined;
    repeatDecision = decision?.promise;
    const admission = Promise.withResolvers<void>();
    admissions = admission.promise;
    const execution = previousDecision
      .then(async () => {
        let batchSignal = executionSignal;
        if (toolRepeatStopped) {
          batchSignal = AbortSignal.abort(new Error("Tool repeat limit reached"));
          await previousExecutions;
        }
        const batch = await executeAsyncTools(message, calls, batchSignal, emitToolEvent, {
          onRepeatDecision: decision
            ? async (blocked) => {
                responseHasDenial ||= blocked;
                pendingHold = undefined;
                classifiedContentCount += message.content.length;
                decision.resolve();
                await previousAdmission;
              }
            : undefined,
          waitForPrevious: () => previousExecutions,
          onParallelStarted: admission.resolve,
          onTerminalLoop,
          hasUnobservedAsyncToolResults,
        });
        batches.push(batch);
        if (batch.fatal) {
          executionAbort.abort(batch.fatal.error);
        }
      })
      .catch((error: unknown) => {
        executionFailure = mergeToolExecutionFailure(executionFailure, error);
        executionAbort.abort(error);
      })
      .finally(() => {
        decision?.resolve();
        admission.resolve();
      });
    executions = Promise.all([previousExecutions, execution]).then(() => {});
  };
  let responseFailure: ExecutedToolCallBatch["fatal"];
  try {
    const streamOptions = {
      ...config,
      apiKey: resolvedApiKey,
      signal: requestSignal,
      onActiveResponse: steering.onActiveResponse,
      asyncToolExecution: llmContext.tools?.some((tool) => tool.name === "sessions_yield") === true,
    };
    providerRequestObservation.trackToolAdmissions(
      streamOptions,
      (index, pendingId) =>
        admittedCalls?.has(index) === true || (pendingId !== undefined && pending(pendingId)),
      (index) => admittedCalls?.get(index),
    );
    const stream = streamFunction(config.model, llmContext, streamOptions);

    return await runAgentCoreStream(
      stream,
      async () => {
        const response = await stream;
        const repetitionGuard = new AssistantRepetitionGuard(config.repetitionGuard);
        const whitespaceRuns = new Map<number, number>();
        let partialMessage: AssistantMessage | null = null;
        let partialIndex: number | undefined;
        let committedContentCount = 0;
        let pendingTextEnd:
          | { update: Extract<AgentEvent, { type: "message_update" }>; index: number }
          | undefined;
        let lastHeldIndex = -1;
        let releasedText: Map<number, TextContent> | undefined;
        let streamedTurnId: string | undefined;

        const remainingFragment = (message: AssistantMessage) =>
          committedContentCount === 0
            ? message
            : { ...message, content: message.content.slice(committedContentCount) };
        const toolPrefix = (
          message: AssistantMessage,
          content: AssistantMessage["content"],
        ): AssistantMessage => {
          const prefix: AssistantMessage = {
            ...message,
            content,
            stopReason: "toolUse",
            usage: createEmptyTransportUsage(),
          };
          if (recoveryEnabled) {
            delete prefix.openclawDelivery;
          }
          return prefix;
        };
        const canHoldAnswer = (message: AssistantMessage) =>
          lastHeldIndex >= committedContentCount ||
          canRecoverToolCalls ||
          message.openclawSplitAnswer;
        const settleAnswer = (message: AssistantMessage): AssistantMessage => {
          if (!signal?.aborted || !canHoldAnswer(message)) {
            if (
              isPendingSplitAnswer(message) &&
              !("display" in message) &&
              !("openclawDisplayContent" in message) &&
              message.content.some((block) => block.type === "text")
            ) {
              return Object.assign({}, message, {
                openclawDisplayContent: splitReplyDisplayContent(message.content, "commentary"),
              });
            }
            return message;
          }
          const content: AssistantMessage["content"] = [];
          for (const [index, block] of message.content.entries()) {
            const kept =
              block.type === "text" ? releasedText?.get(committedContentCount + index) : block;
            if (kept) {
              content.push(kept);
            }
          }
          if (content.some((block) => block.type === "toolCall")) {
            return { ...message, content };
          }
          if (!content.length) {
            content.push({ type: "text", text: "" });
          }
          if (message.stopReason === "aborted") {
            return { ...message, content };
          }
          return prepareAssistantMessage({
            ...createFailureMessage(
              config.model,
              signal.reason instanceof Error ? signal.reason : new Error("Agent run aborted"),
              true,
            ),
            content,
            responseId: message.responseId,
            turnId: message.turnId,
            usage: message.usage,
          });
        };
        const startFragment = async (message: AssistantMessage) => {
          partialIndex = context.messages.push(message) - 1;
          await emit({ type: "message_start", message: { ...message } });
          return partialIndex;
        };
        const commitFragment = async (
          source: AssistantMessage,
          delivery?: "prefix" | "progress",
        ) => {
          const fragment: AssistantMessage =
            delivery &&
            source.content.some((block) => block.type === "toolCall") &&
            source.content.some((block) => block.type === "text")
              ? {
                  ...source,
                  openclawSplitAnswer: true,
                  ...(source.stopReason === "stop" ? { endTurn: false } : {}),
                }
              : source;
          let message = settleAnswer(fragment);
          if (partialIndex === undefined) {
            const index = await startFragment(message);
            if (signal?.aborted) {
              message = settleAnswer(fragment);
              context.messages[index] = message;
            }
          } else {
            context.messages.splice(partialIndex, 1);
            context.messages.push(message);
          }
          if (
            pendingTextEnd &&
            (delivery !== "prefix" ||
              pendingTextEnd.index < committedContentCount + message.content.length)
          ) {
            const { update, index } = pendingTextEnd;
            pendingTextEnd = undefined;
            const event = update.assistantMessageEvent;
            const contentIndex = index - committedContentCount;
            const block = message.content[contentIndex];
            if (event.type === "text_end" && block?.type === "text") {
              if (
                !delivery &&
                !signal?.aborted &&
                !("display" in message && message.display === false) &&
                hasFinalAnswerAfterToolCalls(message, config.enforceFinalTag) &&
                (message.content.length === 1 ||
                  (resolvePostToolReply(
                    {
                      stopReason: message.stopReason,
                      content: [block],
                    },
                    config.enforceFinalTag,
                  )?.kind === "final_answer" &&
                    !hasFinalAnswerAfterToolCalls(
                      {
                        stopReason: message.stopReason,
                        content: message.content.filter((_, i) => i !== contentIndex),
                      },
                      config.enforceFinalTag,
                    )))
              ) {
                delete update.holdForToolSettlement;
                (releasedText ??= new Map()).set(index, block);
              }
              const committedIndex = context.messages.length - 1;
              await emit({
                ...update,
                message,
                assistantMessageEvent: {
                  ...event,
                  contentIndex,
                  content: block.text,
                  partial: message,
                },
              });
              if (signal?.aborted && context.messages[committedIndex] === message) {
                message = settleAnswer(fragment);
                context.messages[committedIndex] = message;
              }
            }
          }
          partialIndex = undefined;
          newMessages.push(message);
          await emit({
            type: "message_end",
            message,
            ...(delivery === "prefix" ? { responseContinues: true as const } : {}),
            ...(delivery ||
            (canHoldAnswer(message) &&
              (signal?.aborted ||
                message.stopReason === "aborted" ||
                message.stopReason === "error")) ||
            isPendingSplitAnswer(message)
              ? { holdForToolSettlement: true as const }
              : {}),
          });
          return message;
        };

        function projectEvent(
          event: Extract<AssistantMessageEvent, { contentIndex: number }>,
          fragment: AssistantMessage,
          completedToolCall: boolean,
        ) {
          if (
            committedContentCount === 0 &&
            !completedToolCall &&
            (!("partial" in event) || event.partial === fragment)
          ) {
            return event;
          }
          const projected = { ...event, contentIndex: event.contentIndex - committedContentCount };
          if ("partial" in event) {
            projected.partial = fragment;
          }
          return projected;
        }

        for await (const event of response) {
          if (pendingTextEnd && event.type !== "done") {
            await emit(pendingTextEnd.update);
            pendingTextEnd = undefined;
          }
          switch (event.type) {
            case "start": {
              if (signal?.aborted) {
                continue;
              }
              const message = event.partial;
              partialMessage = message;
              await startFragment(message);
              break;
            }

            case "text_start":
            case "text_delta":
            case "text_end":
            case "thinking_start":
            case "thinking_delta":
            case "thinking_end":
            case "toolcall_start":
            case "toolcall_delta":
            case "toolcall_end":
              if (signal?.aborted) {
                continue;
              }
              if (partialMessage) {
                const delta =
                  event.type === "text_delta" || event.type === "thinking_delta"
                    ? event.delta
                    : undefined;
                let message: AssistantMessage = partialMessage;
                if ("partial" in event && event.partial) {
                  message = event.partial;
                } else if (event.type === "text_delta") {
                  message = appendTextDeltaToAssistantMessage(
                    partialMessage,
                    event.contentIndex,
                    event.delta,
                  );
                }
                partialMessage = message;
                if (event.contentIndex < committedContentCount) {
                  break;
                }
                if (event.type === "toolcall_delta") {
                  const run = trailingWhitespaceRun(
                    event.delta,
                    whitespaceRuns.get(event.contentIndex) ?? 0,
                    DEGENERATE_WHITESPACE_RUN_CHARS,
                  );
                  if (run >= DEGENERATE_WHITESPACE_RUN_CHARS) {
                    modelAbort.abort(
                      Object.assign(new Error(DEGENERATE_OUTPUT_ERROR_MESSAGE), {
                        code: DEGENERATE_OUTPUT_ERROR_CODE,
                      }),
                    );
                    const block = message.content[event.contentIndex];
                    return await finalizeAssistantMessage({
                      ...message,
                      stopReason: "error",
                      errorCode: DEGENERATE_OUTPUT_ERROR_CODE,
                      errorMessage: DEGENERATE_OUTPUT_ERROR_MESSAGE,
                      diagnostics: [
                        ...(message.diagnostics ?? []),
                        {
                          type: DEGENERATE_OUTPUT_ERROR_CODE,
                          timestamp: Date.now(),
                          details: {
                            toolName: block?.type === "toolCall" ? block.name : undefined,
                          },
                        },
                      ],
                    });
                  }
                  whitespaceRuns.set(event.contentIndex, run);
                }
                const stopped = repetitionGuard.check(
                  message,
                  committedContentCount,
                  event.type === "toolcall_end" ? undefined : event.contentIndex,
                  delta,
                );
                if (stopped) {
                  modelAbort.abort(new Error(REPETITIVE_OUTPUT_ERROR_MESSAGE));
                  return await finalizeAssistantMessage(stopped);
                }
                const fragment = remainingFragment(message);
                if (partialIndex === undefined) {
                  await startFragment(fragment);
                  if (signal?.aborted) {
                    continue;
                  }
                } else {
                  context.messages[partialIndex] = fragment;
                }
                const completedToolCall = event.type === "toolcall_end";
                const fragmentEvent = projectEvent(event, fragment, completedToolCall);
                if (
                  recoveryEnabled &&
                  (event.type === "toolcall_start" || event.type === "toolcall_delta")
                ) {
                  (unfinishedCalls ??= new Set()).add(event.contentIndex);
                  pendingHold = undefined;
                } else if (completedToolCall) {
                  unfinishedCalls?.delete(event.contentIndex);
                  pendingHold = undefined;
                }
                const holdForToolSettlement =
                  (event.type === "text_start" ||
                    event.type === "text_delta" ||
                    event.type === "text_end") &&
                  ((pendingHold ??=
                    shouldHoldForSettlement(message.content, unfinishedCalls) ||
                    hasHeldLead(fragment.content)) ||
                    (canRecoverToolCalls && isUnphasedText(message.content[event.contentIndex])));
                const deferTextEnd =
                  canRecoverToolCalls && event.type === "text_end" && !holdForToolSettlement;
                const held =
                  holdForToolSettlement ||
                  deferTextEnd ||
                  (event.type === "text_delta" &&
                    canRecoverToolCalls &&
                    (recovering ||
                      committedContentCount > 0 ||
                      message.content.some((item) => item.type === "toolCall")));
                if (held) {
                  lastHeldIndex = Math.max(lastHeldIndex, event.contentIndex);
                } else if (
                  canRecoverToolCalls &&
                  (event.type === "text_delta" || event.type === "text_end")
                ) {
                  const block = message.content[event.contentIndex];
                  if (block?.type === "text") {
                    const text =
                      event.type === "text_end"
                        ? event.content
                        : (releasedText?.get(event.contentIndex)?.text ?? "") + event.delta;
                    (releasedText ??= new Map()).set(event.contentIndex, { ...block, text });
                  }
                }
                const update: Extract<AgentEvent, { type: "message_update" }> = {
                  type: "message_update",
                  ...(held ? { holdForToolSettlement: true as const } : {}),
                  assistantMessageEvent: fragmentEvent,
                  message:
                    event.type === "text_delta" && !event.partial
                      ? Object.freeze(fragment)
                      : { ...fragment },
                };
                if (deferTextEnd) {
                  pendingTextEnd = { update, index: event.contentIndex };
                } else {
                  await emit(update);
                }
                if (
                  completedToolCall &&
                  event.toolCall.async &&
                  pending(event.toolCall.id) &&
                  message.content
                    .slice(committedContentCount, event.contentIndex)
                    .every((item) => item.type !== "toolCall" || item.async === true)
                ) {
                  let prefix = structuredClone(
                    toolPrefix(
                      message,
                      message.content.slice(committedContentCount, event.contentIndex + 1),
                    ),
                  );
                  if (streamedTurnId) {
                    prefix.turnId = streamedTurnId;
                  }
                  prefix = prepareAssistantMessage(ensureToolTurnIdentity(prefix));
                  streamedTurnId ??= prefix.turnId;
                  await commitFragment(prefix, recoveryEnabled ? "prefix" : undefined);
                  enqueueTools(prefix, committedContentCount);
                  committedContentCount = event.contentIndex + 1;
                }
              }
              break;

            case "done":
            case "error":
              return await finalizeAssistantMessage(
                event.type === "done" ? event.message : event.error,
              );
          }
        }

        return await finalizeAssistantMessage();

        async function finalizeAssistantMessage(terminal?: AssistantMessage) {
          const stoppedTerminal =
            terminal?.errorCode === REPETITIVE_OUTPUT_ERROR_CODE ||
            terminal?.errorCode === DEGENERATE_OUTPUT_ERROR_CODE
              ? terminal
              : terminal && repetitionGuard.check(terminal, committedContentCount);
          if (stoppedTerminal) {
            modelAbort.abort(new Error(REPETITIVE_OUTPUT_ERROR_MESSAGE));
          }
          abortFailedResponse(stoppedTerminal ?? terminal);
          const providerResult = await response.result();
          const stopped =
            stoppedTerminal ?? repetitionGuard.check(providerResult, committedContentCount);
          if (stopped) {
            modelAbort.abort(new Error(REPETITIVE_OUTPUT_ERROR_MESSAGE));
          }
          const result = stopped ? { ...stopped, usage: providerResult.usage } : providerResult;
          abortFailedResponse(result);
          const outputLimit = isResponsesOutputLimitToolCallError(result);
          if (outputLimit) {
            await executions;
          }
          const remainder = remainingFragment(result);
          const normalizedToolTail =
            committedContentCount > 0 &&
            remainder.stopReason === "toolUse" &&
            !remainder.content.some((item) => item.type === "toolCall");
          let finalMessage: AssistantMessage & { display?: boolean } = prepareAssistantMessage(
            ensureToolTurnIdentity(
              removeNonExecutableToolCalls({
                ...remainder,
                ...(normalizedToolTail ? { stopReason: "stop" as const } : {}),
                ...(streamedTurnId ? { turnId: streamedTurnId } : {}),
                ...(outputLimit && signal?.aborted
                  ? { stopReason: "aborted" }
                  : outputLimit && hasTerminalToolOutput(batches)
                    ? { errorCode: PROVIDER_FAILURE_WITH_OUTPUT_ERROR_CODE }
                    : {}),
              }),
            ),
          );
          let commitAnswer: ((answer: AssistantMessage) => Promise<AssistantMessage>) | undefined;
          const pendingTools =
            recoveryEnabled &&
            finalMessage.content.some(
              (item) => item.type === "toolCall" && !executedIds.has(item.id),
            );
          const successful =
            finalMessage.stopReason === "stop" || finalMessage.stopReason === "toolUse";
          const projection =
            recoveryEnabled && successful
              ? resolvePostToolReply(finalMessage, config.enforceFinalTag)
              : undefined;
          const answer = projection?.kind;
          const split =
            recoveryEnabled &&
            (successful || finalMessage.stopReason === "length") &&
            (committedContentCount > 0 ||
              (pendingTools &&
                (finalMessage.stopReason !== "toolUse" ||
                  answer !== undefined ||
                  signal?.aborted)));
          if (split) {
            const boundary =
              finalMessage.content.findLastIndex((item) => item.type === "toolCall") + 1;
            if (boundary > 0) {
              const prefix = await commitFragment(
                toolPrefix(finalMessage, finalMessage.content.slice(0, boundary)),
                "prefix",
              );
              committedContentCount += boundary;
              enqueueTools(prefix);
            }
            finalMessage = {
              ...finalMessage,
              content: finalMessage.content.slice(boundary),
              stopReason: finalMessage.stopReason === "length" ? "length" : "stop",
              openclawSplitAnswer: true,
            };
          }
          const settleReply = (message: AssistantMessage & { display?: boolean }) => {
            if (
              !projection ||
              message.endTurn === false ||
              message.stopReason !== "stop" ||
              signal?.aborted ||
              message.display !== undefined ||
              "openclawDisplayContent" in message
            ) {
              return message;
            }
            if (answer === "silent") {
              return { ...message, display: false };
            }
            if (projection.displayContent) {
              return { ...message, openclawDisplayContent: projection.displayContent };
            }
            if (
              answer === "unphased" &&
              message.openclawSplitAnswer &&
              hasUnphasedAnswerBesideCommentary(message)
            ) {
              return {
                ...message,
                openclawDisplayContent: splitReplyDisplayContent(message.content, "final_answer"),
              };
            }
            return message;
          };
          if (split) {
            commitAnswer = (message) => {
              if (
                !answer &&
                message.stopReason === "stop" &&
                message.endTurn !== false &&
                message.content.some((block) => block.type === "text" && block.text.trim())
              ) {
                return commitFragment({ ...message, endTurn: false, openclawToolTurnEnded: true });
              }
              return commitFragment(settleReply(message));
            };
            if (partialIndex === undefined && !signal?.aborted && answer && answer !== "silent") {
              if (repeatDecision && shouldHoldForSettlement(result.content)) {
                await repeatDecision;
              }
              if (!responseHasDenial && !executionFailure && !signal?.aborted) {
                await startFragment(finalMessage);
              }
            }
          } else {
            const unfinished = recoveryEnabled && finalMessage.endTurn === false;
            const progress =
              pendingTools ||
              unfinished ||
              hasHeldLead(finalMessage.content) ||
              shouldHoldForSettlement(result.content);
            if (
              (unfinished && successful) ||
              (canRecoverToolCalls && hasUnphasedAnswerBesideCommentary(finalMessage))
            ) {
              finalMessage = { ...finalMessage, openclawSplitAnswer: true };
            }
            finalMessage = await commitFragment(
              settleReply(finalMessage),
              progress && !answer ? "progress" : undefined,
            );
            if (executedIds.size > 0) {
              enqueueTools(finalMessage);
            }
          }
          await executions;
          let continuationRequired: boolean;
          try {
            if (executionFailure) {
              throw executionFailure.error;
            }
            continuationRequired = await steering.finish();
          } catch (error) {
            await settleFailedAnswer(commitAnswer, finalMessage, error);
            throw error;
          }
          return {
            message: finalMessage,
            executedIds,
            batches,
            continuationRequired,
            commitAnswer,
          };
        }
      },
      runtime,
    );
  } catch (error) {
    responseFailure = { error };
    throw error;
  } finally {
    executionAbort.abort(new Error("Model response closed"));
    await executions;
    if (executionFailure) {
      responseFailure = mergeToolExecutionFailure(responseFailure, executionFailure.error);
    }
    if (responseFailure) {
      for (const batch of batches) {
        if (batch.fatal) {
          responseFailure = mergeToolExecutionFailure(responseFailure, batch.fatal.error);
        }
      }
    }
    try {
      await steering.finish();
    } catch (error) {
      if (!responseFailure) {
        for (const batch of batches) {
          if (batch.fatal) {
            responseFailure = mergeToolExecutionFailure(responseFailure, batch.fatal.error);
          }
        }
      }
      responseFailure = mergeToolExecutionFailure(responseFailure, error);
    }
    if (responseFailure) {
      // oxlint-disable-next-line eslint/no-unsafe-finally -- Rethrow the primary and drained failures together.
      throw responseFailure.error;
    }
  }
}
