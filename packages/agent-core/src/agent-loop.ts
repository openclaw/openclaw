import type { AssistantMessage, ToolResultMessage } from "@openclaw/llm-core";
import { coerceErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { completeToolRepeatStopBatch, guardToolRepeatBatch } from "./agent-loop-repeat-batch.js";
import {
  commitInputMessages,
  createStreamedSteeringConfig,
  getSteeringAtCheckpoint,
  getSteeringBetweenTools,
  isUserInput,
} from "./agent-loop-steering.js";
import {
  prepareToolCallExecution,
  prepareResolvedToolCall,
  launchParallelToolCalls,
  settleEarlierToolCalls,
  type ToolPlanState,
  type FinalizedToolCallEntry,
  type ReadyPreparedToolCall,
  type StartedToolCall,
  type PreparedToolCall,
  type ExecutedToolCallOutcome,
} from "./agent-loop-tool-execution.js";
import {
  emitToolResultMessage,
  publishToolResultMessage,
  emitToolExecutionStart,
  emitToolExecutionEnd,
  settleFailedAnswer,
  streamAgentResponse,
  type AgentEventSink,
  type AsyncToolBatchScheduling,
  type ExecutedToolCallBatch,
} from "./agent-stream-response.js";
import { TranscriptNotContinuableError } from "./errors.js";
import {
  getInternalBeforeRequest,
  getInternalToolTurnInputScope,
  getInternalSteeringQueueObserver,
  type InternalBeforeRequestHook,
} from "./internal-hooks.js";
import { isOpenClawSystemUpdateMessage } from "./operator-messages.js";
import { resolveAgentReasoningOption } from "./reasoning.js";
import type { AgentCoreStreamRuntimeDeps } from "./runtime-deps.js";
import {
  combineExecutedToolBatches,
  drainToolCallGroup,
  mergeRejectedToolOutcomes,
  mergeToolExecutionFailure,
  resolveToolBatchTermination,
} from "./tool-batch-completion.js";
import {
  completeUnstartedToolCall,
  completeStartedToolCall,
  finalizeToolCallOutcome,
  finalizeExecutedToolCall,
  immediateToolCallError,
  hidesToolCallFromChannelProgress,
  type ResolvedToolCallOutcome,
  type FinalizedToolCallOutcome,
  type ImmediateToolCallOutcome,
} from "./tool-call-outcome.js";
import { captureAgentToolInputScope } from "./tool-execution-context.js";
import {
  TOOL_REPEAT_LIMIT_CODE,
  createToolRepeatState,
  createToolRepeatStopResult,
  formatToolRepeatStopMessage,
  toolRepeatGuidanceId,
  resetToolRepeatState,
  type ToolRepeatState,
  type ToolRepeatVerdict,
} from "./tool-repeat-guard.js";
import {
  appendInterruptedTurnMessage,
  canResumeSplitAnswer,
  createFailureMessage,
  isTurnHandoffAbort,
} from "./turn-interruption.js";
import { createLoopTurnTaint } from "./turn-taint.js";
import type {
  AgentContext,
  AgentLoopConfig,
  AgentLoopTurnUpdate,
  AgentMessage,
  AgentToolCall,
  StreamFn,
} from "./types.js";

export type { AgentEventSink } from "./agent-stream-response.js";

export async function runAgentLoop(
  prompts: AgentMessage[],
  context: AgentContext,
  config: AgentLoopConfig,
  emit: AgentEventSink,
  signal?: AbortSignal,
  streamFn?: StreamFn,
  runtime?: AgentCoreStreamRuntimeDeps,
): Promise<AgentMessage[]> {
  const newMessages: AgentMessage[] = [];
  const repeatState = config.toolRepeatState ?? createToolRepeatState();
  const state = { context: { ...context, messages: [...context.messages] } };
  const promptContext = prompts.filter(isOpenClawSystemUpdateMessage);
  const inputPrompts = prompts.filter((message) => !isOpenClawSystemUpdateMessage(message));
  if (config.resumeToolRepeatInput) {
    const index = inputPrompts.findIndex(isUserInput);
    const retry = inputPrompts[index];
    if (retry?.role === "user") {
      inputPrompts[index] = { ...retry, synthetic: true };
    }
  }
  const customPrompt =
    !config.resumeToolRepeatInput && inputPrompts.some((prompt) => prompt.role === "custom");
  const boundary =
    repeatState.recovery && !customPrompt
      ? undefined
      : context.messages.findLast(
          (message) =>
            isUserInput(message) ||
            (customPrompt &&
              message.role === "custom" &&
              message.customType === "openclaw:turn-aborted") ||
            (message.role === "assistant" &&
              (message.openclawToolTurnEnded ||
                (customPrompt &&
                  (message.stopReason === "error" ||
                    message.stopReason === "length" ||
                    (message.stopReason === "aborted" && repeatState.recovery !== undefined))) ||
                (message.stopReason === "stop" &&
                  message.endTurn !== false &&
                  (!Array.isArray(message.content) ||
                    !message.content.some((item) => item.type === "toolCall"))))) ||
            (message.role === "toolResult" && message.openclawRecoveryPending !== undefined),
        );
  const pendingRecovery = boundary?.role === "toolResult" && boundary.openclawRecoveryPending;
  const missingRecovery = pendingRecovery && !repeatState.recovery;
  const attempts = config.toolRepeatRecoveryAttempts;
  const recoveryAttempts = attempts === 1 || attempts === 2 ? attempts : undefined;
  const freshCustomPrompt = Boolean(
    customPrompt &&
    recoveryAttempts &&
    config.toolRepeatGuard !== false &&
    boundary &&
    boundary.role !== "user" &&
    !pendingRecovery,
  );
  if (missingRecovery && !inputPrompts.some(isUserInput)) {
    throw new TranscriptNotContinuableError(context.messages.at(-1)?.role ?? "toolResult");
  }
  await emit({ type: "agent_start" });
  await emit({ type: "turn_start" });
  await commitInputMessages(
    inputPrompts,
    state.context,
    config,
    emit,
    newMessages,
    signal,
    () => resetToolRepeatState(repeatState),
    freshCustomPrompt,
  );
  if (
    inputPrompts.length > 0 &&
    (newMessages.length === 0 || (missingRecovery && !newMessages.some(isUserInput)))
  ) {
    await emit({ type: "agent_end", messages: newMessages });
    return newMessages;
  }
  return runLoop(
    state,
    newMessages,
    {
      ...config,
      toolRepeatState: repeatState,
      toolRepeatRecoveryAttempts: recoveryAttempts,
    },
    signal,
    emit,
    streamFn,
    runtime,
    promptContext,
    getInternalBeforeRequest(config),
  );
}

export async function runAgentLoopContinue(
  context: AgentContext,
  config: AgentLoopConfig,
  emit: AgentEventSink,
  signal?: AbortSignal,
  streamFn?: StreamFn,
  runtime?: AgentCoreStreamRuntimeDeps,
): Promise<AgentMessage[]> {
  const lastMessage = context.messages.at(-1);
  if (!lastMessage) {
    throw new Error("Cannot continue: no messages in context");
  }
  if (lastMessage.role === "assistant" && !canResumeSplitAnswer(lastMessage, context.messages)) {
    throw new TranscriptNotContinuableError(lastMessage.role);
  }
  return runAgentLoop([], context, config, emit, signal, streamFn, runtime);
}

function settledProviderResponse(
  messages: AgentMessage[],
  start: number,
  message: AssistantMessage,
  terminal: boolean,
  continues: boolean,
): AssistantMessage {
  const parts = messages.slice(start).filter((part) => part.role === "assistant");
  if (parts.length === 1 && !message.content.some((block) => block.type === "toolCall")) {
    return message;
  }
  const content = parts.flatMap((part) => part.content);
  const completed = {
    ...message,
    content,
    openclawSplitAnswer: true as const,
    ...(terminal ? { openclawToolTurnEnded: true as const } : {}),
    ...(continues && message.stopReason === "stop" ? { endTurn: false } : {}),
  };
  if (
    completed.stopReason === "stop" &&
    completed.endTurn === false &&
    !completed.openclawToolTurnEnded &&
    content.some((block) => block.type === "toolCall" && !block.async)
  ) {
    completed.stopReason = "toolUse";
  }
  if (parts.some((part) => "openclawDisplayContent" in part)) {
    const display = parts.flatMap((part) => {
      const projected = "openclawDisplayContent" in part ? part.openclawDisplayContent : undefined;
      return Array.isArray(projected) ? projected : part.content;
    });
    return Object.assign(completed, { openclawDisplayContent: display });
  }
  return completed;
}

async function runLoop(
  state: { context: AgentContext },
  newMessages: AgentMessage[],
  { onResponseCompleted, ...initialConfig }: AgentLoopConfig & { toolRepeatState: ToolRepeatState },
  signal: AbortSignal | undefined,
  emit: AgentEventSink,
  streamFn?: StreamFn,
  runtime?: AgentCoreStreamRuntimeDeps,
  initialPromptContext: AgentMessage[] = [],
  beforeRequest?: InternalBeforeRequestHook,
): Promise<AgentMessage[]> {
  let config = initialConfig;
  let promptContext = initialPromptContext;
  let firstTurn = true;
  let prepareContinuation: AgentLoopTurnUpdate["prepareContinuation"];
  let turnOpen = true;
  const turnTaint = createLoopTurnTaint(state.context.messages);
  const { toolRepeatState } = initialConfig;
  let pendingMessages: AgentMessage[] = [];
  let pendingRepeatStop: ToolRepeatVerdict | undefined;
  const drainContext = () =>
    getInternalSteeringQueueObserver(config.getSteeringMessages)?.drainContext?.() ?? [];
  const stopIfAborted = async (): Promise<boolean> => {
    if (!signal?.aborted) {
      return false;
    }
    if (runtime?.isLocalError?.(signal.reason)) {
      throw signal.reason;
    }
    const abortedMessage = turnTaint.markAssistant(
      createFailureMessage(
        config.model,
        signal.reason instanceof Error ? signal.reason : new Error("Agent run aborted"),
        true,
      ),
    );
    newMessages.push(abortedMessage);
    if (!turnOpen) {
      await emit({ type: "turn_start" });
      turnOpen = true;
    }
    await emit({ type: "message_start", message: abortedMessage });
    await emit({ type: "message_end", message: abortedMessage });
    await emit({ type: "turn_end", message: abortedMessage, toolResults: [] });
    turnOpen = false;
    if (!isTurnHandoffAbort(signal)) {
      await appendInterruptedTurnMessage(newMessages, emit);
    }
    await emit({ type: "agent_end", messages: newMessages });
    return true;
  };

  const commitMessages = (messagesToInject: AgentMessage[]) => {
    return commitInputMessages(
      messagesToInject,
      state.context,
      config,
      emit,
      newMessages,
      signal,
      () => {
        turnTaint.reset();
        pendingRepeatStop = undefined;
        resetToolRepeatState(toolRepeatState);
      },
    );
  };
  const commitPendingMessages = () => {
    const messages = pendingMessages;
    pendingMessages = [];
    return commitMessages(messages);
  };
  while (true) {
    let hasMoreToolCalls = firstTurn || !prepareContinuation;

    while (hasMoreToolCalls || pendingMessages.length > 0) {
      if (await stopIfAborted()) {
        return newMessages;
      }

      if (!firstTurn) {
        await emit({ type: "turn_start" });
        turnOpen = true;
      } else {
        firstTurn = false;
      }

      if (pendingRepeatStop && toolRepeatState.recovery) {
        const updates = drainContext();
        if (updates.length) {
          await commitMessages(updates);
          if (await stopIfAborted()) {
            return newMessages;
          }
        }
      }
      const injectedMessage = pendingMessages.length > 0 && (await commitPendingMessages());
      if (await stopIfAborted()) {
        return newMessages;
      }
      if (pendingRepeatStop) {
        const reason = formatToolRepeatStopMessage(pendingRepeatStop);
        const terminalMessage = {
          ...createFailureMessage(config.model, new Error(reason), false),
          errorCode: TOOL_REPEAT_LIMIT_CODE,
          content: [{ type: "text" as const, text: reason }],
        };
        state.context.messages.push(terminalMessage);
        newMessages.push(terminalMessage);
        await emit({ type: "message_start", message: terminalMessage });
        await emit({ type: "message_end", message: terminalMessage });
        await emit({ type: "turn_end", message: terminalMessage, toolResults: [] });
        turnOpen = false;
        await emit({ type: "agent_end", messages: newMessages });
        return newMessages;
      }
      if (!injectedMessage && !hasMoreToolCalls) {
        continue;
      }

      if (prepareContinuation) {
        const prepare = prepareContinuation;
        const update = (await prepare(state.context)) ?? state.context;
        state.context = {
          ...state.context,
          systemPrompt: update.systemPrompt,
          tools: update.tools,
        };
        if (await stopIfAborted()) {
          return newMessages;
        }
      }

      if (beforeRequest) {
        const requestMessages = await beforeRequest(signal);
        if (requestMessages?.length) {
          state.context.messages.push(...requestMessages);
          newMessages.push(...requestMessages);
        }
        if (await stopIfAborted()) {
          return newMessages;
        }
      }

      if (!injectedMessage) {
        const steering = getSteeringAtCheckpoint(config);
        pendingMessages = Array.isArray(steering) ? steering : await steering;
        await commitPendingMessages();
        if (await stopIfAborted()) {
          return newMessages;
        }
      }

      const queuedContext = drainContext();
      const guidance = toolRepeatState.recovery?.pendingGuidance;
      if (guidance) {
        const id = toolRepeatGuidanceId(guidance);
        const matches = (message: AgentMessage) => toolRepeatGuidanceId(message) === id;
        if (
          !id ||
          (!state.context.messages.some(matches) &&
            !promptContext.some(matches) &&
            !queuedContext.some(matches))
        ) {
          promptContext.push(guidance);
        }
      }
      if (promptContext.length > 0 || queuedContext.length > 0) {
        pendingMessages = [...promptContext, ...queuedContext];
        promptContext = [];
        await commitPendingMessages();
        if (await stopIfAborted()) {
          return newMessages;
        }
      }

      const toolPlan: ToolPlanState = { executionStarted: false, launches: [] };
      const streamedSteering = createStreamedSteeringConfig(config);
      const responseStart = newMessages.length;
      const streamed = await streamAgentResponse(
        state.context,
        turnTaint.streamConfig(config),
        signal,
        emit,
        newMessages,
        (assistantMessage, toolCalls, executionSignal, toolEmit, scheduling) =>
          executeToolCalls(
            state.context,
            assistantMessage,
            streamedSteering.config,
            executionSignal,
            toolEmit,
            toolRepeatState,
            toolPlan,
            toolCalls,
            scheduling,
            scheduling.hasUnobservedAsyncToolResults,
            runtime?.isLocalError,
          ),
        turnTaint.markAssistant,
        streamFn,
        runtime,
      );
      let { message } = streamed;

      const providerFailed = message.stopReason === "error" || message.stopReason === "aborted";
      if (!providerFailed && toolRepeatState.recovery) {
        toolRepeatState.recovery.pendingGuidance = undefined;
      }
      const remainingToolCalls = providerFailed
        ? []
        : message.content.filter(
            (item): item is AgentToolCall =>
              item.type === "toolCall" &&
              !streamed.executedIds.has(item.id) &&
              (message.stopReason === "toolUse" || item.async === true),
          );
      const terminalToolBatch =
        remainingToolCalls.length > 0
          ? await executeToolCalls(
              state.context,
              message,
              streamedSteering.getTerminalConfig(),
              signal,
              emit,
              toolRepeatState,
              toolPlan,
              remainingToolCalls,
              undefined,
              streamed.executedIds.size > 0,
              runtime?.isLocalError,
            )
          : undefined;
      const batches = [...streamed.batches, ...(terminalToolBatch ? [terminalToolBatch] : [])];
      let executedToolBatch: ExecutedToolCallBatch | undefined;
      try {
        const deferred = toolRepeatState.recovery && terminalToolBatch?.messages.at(-1);
        try {
          executedToolBatch = batches.length
            ? combineExecutedToolBatches(config, message, batches)
            : undefined;
        } finally {
          if (deferred && terminalToolBatch) {
            if (
              executedToolBatch?.terminate &&
              !executedToolBatch.fatal &&
              !streamed.continuationRequired &&
              !signal?.aborted
            ) {
              deferred.openclawRecoveryPending = false;
            }
            const published = await publishToolResultMessage(deferred, emit);
            terminalToolBatch.messages[terminalToolBatch.messages.length - 1] = published;
            if (executedToolBatch) {
              executedToolBatch.messages[executedToolBatch.messages.length - 1] = published;
            }
          }
        }
        if (streamed.commitAnswer && executedToolBatch?.fatal) {
          throw executedToolBatch.fatal.error;
        }
      } catch (error) {
        await settleFailedAnswer(streamed.commitAnswer, message, error);
        throw error;
      }
      const terminal = executedToolBatch?.terminate === true && !streamed.continuationRequired;
      if (streamed.commitAnswer) {
        if (!terminal) {
          const recovering =
            toolRepeatState.recovery?.pendingGuidance &&
            message.endTurn !== false &&
            message.stopReason === "stop";
          message = {
            ...message,
            stopReason: recovering ? "toolUse" : message.stopReason,
            endTurn: false,
          };
        } else if (message.endTurn === false) {
          message = { ...message, openclawToolTurnEnded: true };
        }
        message = await streamed.commitAnswer(message);
      }
      const toolResults = executedToolBatch?.messages ?? [];
      turnTaint.observeTools(toolResults);
      hasMoreToolCalls =
        streamed.continuationRequired ||
        (message.stopReason === "stop" &&
          message.endTurn === false &&
          !executedToolBatch?.terminate) ||
        (executedToolBatch !== undefined && !executedToolBatch.terminate);
      pendingMessages = executedToolBatch?.steeringMessages ?? [];
      for (const result of terminalToolBatch?.messages ?? []) {
        state.context.messages.push(result);
        newMessages.push(result);
      }

      try {
        await emit({ type: "turn_end", message, toolResults });
      } catch (error) {
        throw mergeToolExecutionFailure(executedToolBatch?.fatal, error).error;
      }
      turnOpen = false;
      if (executedToolBatch?.fatal) {
        throw executedToolBatch.fatal.error;
      }
      if (onResponseCompleted) {
        await onResponseCompleted(
          settledProviderResponse(newMessages, responseStart, message, terminal, hasMoreToolCalls),
        );
      }
      if (message.stopReason === "aborted" && (!executedToolBatch?.repeatStop || signal?.aborted)) {
        if (signal?.aborted && runtime?.isLocalError?.(signal.reason)) {
          throw signal.reason;
        }
        if (signal?.aborted && !isTurnHandoffAbort(signal)) {
          await appendInterruptedTurnMessage(newMessages, emit);
        }
        await emit({ type: "agent_end", messages: newMessages });
        return newMessages;
      }
      if (await stopIfAborted()) {
        return newMessages;
      }
      if (executedToolBatch?.repeatStop) {
        pendingRepeatStop = executedToolBatch.repeatStop;
        if (!toolRepeatState.recovery) {
          pendingMessages = [];
        } else {
          if (pendingMessages.length === 0) {
            const steering = getSteeringAtCheckpoint(config);
            pendingMessages = Array.isArray(steering) ? steering : await steering;
          }
          if (!pendingMessages.some(isUserInput)) {
            const followUps = await config.getFollowUpMessages?.();
            if (followUps?.length) {
              pendingMessages = [...pendingMessages, ...followUps];
            }
          }
        }
        if (!pendingMessages.some(isUserInput)) {
          hasMoreToolCalls = true;
          continue;
        }
      }

      if (providerFailed) {
        await emit({ type: "agent_end", messages: newMessages });
        return newMessages;
      }

      const nextTurnSnapshot = await config.prepareNextTurn?.({
        message,
        toolResults,
        context: state.context,
        newMessages,
      });
      prepareContinuation = nextTurnSnapshot?.prepareContinuation;
      if (nextTurnSnapshot) {
        state.context = nextTurnSnapshot.context ?? state.context;
        const nextModel = nextTurnSnapshot.model ?? config.model;
        const nextThinkingLevel = nextTurnSnapshot.thinkingLevel ?? config.thinkingLevel;
        const shouldResolveReasoning =
          nextTurnSnapshot.thinkingLevel !== undefined ||
          (nextTurnSnapshot.model !== undefined && nextThinkingLevel !== undefined);
        const nextReasoning =
          shouldResolveReasoning && nextThinkingLevel !== undefined
            ? resolveAgentReasoningOption(nextModel, nextThinkingLevel)
            : config.reasoning;
        config = Object.assign({}, config, {
          model: nextModel,
          thinkingLevel: nextThinkingLevel,
          reasoning: nextReasoning,
        });
      }
      if (await stopIfAborted()) {
        return newMessages;
      }

      if (pendingMessages.length === 0) {
        if (
          !nextTurnSnapshot?.stop &&
          (await config.shouldStopAfterTurn?.({
            message,
            toolResults,
            context: state.context,
            newMessages,
          }))
        ) {
          await emit({ type: "agent_end", messages: newMessages });
          return newMessages;
        }

        const steering = getSteeringAtCheckpoint(config);
        pendingMessages = Array.isArray(steering) ? steering : await steering;
      }
      if (await stopIfAborted()) {
        return newMessages;
      }
      if (nextTurnSnapshot?.stop) {
        await commitPendingMessages();
        await emit({ type: "agent_end", messages: newMessages });
        return newMessages;
      }
    }

    pendingMessages = (await config.getFollowUpMessages?.()) || [];
    if (pendingMessages.length === 0) {
      const finalSteering = getSteeringAtCheckpoint(config);
      pendingMessages = Array.isArray(finalSteering) ? finalSteering : await finalSteering;
    }
    if (pendingMessages.length === 0) {
      break;
    }
  }

  await emit({ type: "agent_end", messages: newMessages });
  return newMessages;
}

async function executeToolCalls(
  currentContext: AgentContext,
  assistantMessage: AssistantMessage,
  config: AgentLoopConfig,
  signal: AbortSignal | undefined,
  emit: AgentEventSink,
  toolRepeatState: ToolRepeatState,
  toolPlan: ToolPlanState,
  toolCalls = assistantMessage.content.filter((c) => c.type === "toolCall"),
  scheduling?: AsyncToolBatchScheduling,
  hasUnobservedAsyncToolResults = false,
  isLocalError?: AgentCoreStreamRuntimeDeps["isLocalError"],
): Promise<ExecutedToolCallBatch> {
  if (config.completesToolTurn) {
    const inputScope = getInternalToolTurnInputScope(config.completesToolTurn);
    for (const toolCall of toolCalls) {
      captureAgentToolInputScope({ assistantMessage, toolCall }, inputScope);
    }
  }
  const batch: ToolBatchContext = {
    currentContext,
    assistantMessage,
    config,
    signal,
    emit,
    resolved: new Map(),
    onParallelStarted: scheduling?.onParallelStarted,
    onTerminalLoop: scheduling?.onTerminalLoop,
    hasUnobservedAsyncToolResults,
    isLocalError,
    toolPlan,
    waitForPrevious: scheduling?.waitForPrevious,
  };
  const stopped =
    config.toolRepeatGuard === false
      ? undefined
      : await guardToolRepeatBatch(batch, toolCalls, toolRepeatState, resolveToolCallTool);
  if (scheduling?.onRepeatDecision) {
    await scheduling.onRepeatDecision(stopped !== undefined || batch.repeatBlocks !== undefined);
  }
  if (stopped) {
    return completeToolRepeatStopBatch(batch, stopped, toolRepeatState.recovery);
  }
  let hasSequentialToolCall = false;
  if (config.toolExecution !== "sequential") {
    for (const toolCall of toolCalls) {
      if (signal?.aborted) {
        break;
      }
      const resolution = await resolveToolCallTool(batch, toolCall);
      if (resolution.kind === "resolved" && resolution.tool?.executionMode === "sequential") {
        hasSequentialToolCall = true;
        break;
      }
    }
  }
  const sequential =
    config.toolExecution === "sequential" ||
    hasSequentialToolCall ||
    getInternalSteeringQueueObserver(config.getSteeringMessages)?.hasPendingInput?.() === true;
  if (sequential && scheduling) {
    await scheduling.waitForPrevious();
  }
  return executeToolCallGroups(batch, toolCalls, sequential);
}

export type ToolBatchContext = {
  currentContext: AgentContext;
  assistantMessage: AssistantMessage;
  config: AgentLoopConfig;
  signal: AbortSignal | undefined;
  emit: AgentEventSink;
  resolved: Map<AgentToolCall, ResolvedToolCallOutcome>;
  repeatNotes?: ToolRepeatVerdict[];
  repeatBlocks?: Map<AgentToolCall, ToolRepeatVerdict>;
  onParallelStarted?: () => void;
  onTerminalLoop?: () => void;
  hasUnobservedAsyncToolResults: boolean;
  toolPlan: ToolPlanState;
  waitForPrevious?: () => Promise<void>;
  isLocalError?: AgentCoreStreamRuntimeDeps["isLocalError"];
};

async function executeToolCallGroups(
  batch: ToolBatchContext,
  toolCalls: AgentToolCall[],
  sequential: boolean,
): Promise<ExecutedToolCallBatch> {
  const finalizedCalls: FinalizedToolCallOutcome[] = [];
  const messages: ToolResultMessage[] = [];
  const publish = async (finalized: FinalizedToolCallOutcome) => {
    const recovery = batch.config.toolRepeatState?.recovery;
    const denied = recovery && batch.repeatBlocks?.has(finalized.toolCall);
    if (!denied) {
      finalizedCalls.push(finalized);
    }
    const defer = recovery && !batch.waitForPrevious && messages.length + 1 === toolCalls.length;
    messages.push(
      await emitToolResultMessage(
        finalized,
        defer ? undefined : batch.emit,
        recovery ? true : undefined,
      ),
    );
  };
  let steeringMessages: AgentMessage[] = [];
  let cursor = 0;
  let fatal: ExecutedToolCallBatch["fatal"];

  while (cursor < toolCalls.length) {
    if (sequential && batch.toolPlan.executionStarted && !batch.signal?.aborted) {
      const steering = getSteeringBetweenTools(batch.config);
      steeringMessages = Array.isArray(steering) ? steering : await steering;
    }
    if (steeringMessages.length > 0) {
      break;
    }

    const entries: FinalizedToolCallEntry[] = [];
    let started: StartedToolCall[] = [];
    let thrown: ExecutedToolCallBatch["fatal"];
    const ordered: Array<FinalizedToolCallOutcome | undefined> = [];
    const settle = async (
      index: number,
      entry: ReadyPreparedToolCall,
      outcome: ExecutedToolCallOutcome,
    ) => {
      const finalized = await completeStartedToolCall(batch, entry, outcome, sequential);
      ordered[index] = finalized;
      return finalized;
    };
    try {
      try {
        while (cursor < toolCalls.length) {
          const toolCall = toolCalls[cursor++];
          if (!toolCall) {
            continue;
          }
          const entry = await prepareToolCallEntry(batch, toolCall);
          entries.push(entry);
          if (!("kind" in entry)) {
            await emitToolExecutionEnd(entry, batch);
          }
          if (sequential || batch.signal?.aborted) {
            break;
          }
        }
      } catch (error) {
        fatal = mergeToolExecutionFailure(fatal, error);
        throw error;
      }

      const hasReady = entries.some((entry) => "kind" in entry);
      if (sequential && batch.toolPlan.executionStarted && hasReady && !batch.signal?.aborted) {
        const steering = getSteeringBetweenTools(batch.config);
        steeringMessages = Array.isArray(steering) ? steering : await steering;
      }
      for (const [index, entry] of entries.entries()) {
        ordered[index] = "kind" in entry ? undefined : entry;
      }

      const launched =
        steeringMessages.length > 0
          ? undefined
          : await launchParallelToolCalls(entries, batch.toolPlan);
      fatal = launched?.rejected ? { error: launched.rejected.error } : undefined;
      started = launched?.started ?? [];
      const startedIndices = new Set(started.map(({ index }) => index));
      if (!sequential && launched?.started.length && !launched.rejected) {
        batch.onParallelStarted?.();
      }
      for (const { index, entry, outcome } of launched?.completed ?? []) {
        await settle(index, entry, outcome);
      }
      const skippedIndex =
        steeringMessages.length > 0 ? 0 : (launched?.rejected?.index ?? entries.length);
      if (steeringMessages.length > 0) {
        for (const entry of entries) {
          if ("kind" in entry) {
            entry.execution.dispose();
          }
        }
      }
      for (let index = skippedIndex; index < entries.length; index++) {
        const entry = entries[index];
        if (!entry || !("kind" in entry) || startedIndices.has(index) || ordered[index]) {
          continue;
        }
        if (!sequential) {
          entry.execution.dispose();
        }
        ordered[index] = await completeUnstartedToolCall(batch, entry.toolCall, {
          reason: fatal ? "admission" : "steering",
          args: entry.execution.args,
          startEmitted: true,
          hideFromChannelProgress: hidesToolCallFromChannelProgress(batch, entry.toolCall),
        });
      }
      if (launched) {
        const settled = await Promise.allSettled(
          started.map(async ({ index, entry, outcome }) => settle(index, entry, await outcome)),
        );
        started = [];
        fatal = mergeRejectedToolOutcomes(fatal, settled);
      }
      try {
        for (const finalized of ordered) {
          if (finalized) {
            await publish(finalized);
          }
        }
      } catch (error) {
        fatal = mergeToolExecutionFailure(fatal, error);
        throw error;
      }
    } catch (error) {
      thrown = mergeToolExecutionFailure(fatal, error);
    } finally {
      thrown =
        (await drainToolCallGroup(
          started,
          entries,
          thrown ?? fatal,
          async ({ index, entry }, outcome) => {
            const finalized = await settle(index, entry, outcome);
            await publish(finalized);
          },
        )) ?? thrown;
    }
    if (thrown) {
      throw thrown.error;
    }
    if (steeringMessages.length > 0 || fatal || batch.signal?.aborted) {
      break;
    }
  }

  if (!fatal && !batch.signal?.aborted && steeringMessages.length === 0) {
    const steering = getSteeringAtCheckpoint(batch.config);
    steeringMessages = Array.isArray(steering) ? steering : await steering;
  }
  const skippedReason = fatal ? "admission" : steeringMessages.length > 0 ? "steering" : undefined;
  try {
    for (; cursor < toolCalls.length; cursor++) {
      const toolCall = toolCalls[cursor];
      if (!toolCall) {
        continue;
      }
      const finalized = await completeUnstartedToolCall(batch, toolCall, {
        reason: skippedReason,
        hideFromChannelProgress: hidesToolCallFromChannelProgress(batch, toolCall),
      });
      await publish(finalized);
    }
  } catch (error) {
    throw mergeToolExecutionFailure(fatal, error).error;
  }

  return {
    messages,
    steeringMessages,
    ...resolveToolBatchTermination(finalizedCalls),
    ...(fatal ? { fatal } : {}),
  };
}

type ValidatedToolCallOutcome = PreparedToolCall | ImmediateToolCallOutcome;

async function prepareToolCallEntry(
  batch: ToolBatchContext,
  toolCall: AgentToolCall,
): Promise<FinalizedToolCallEntry> {
  const hideFromChannelProgress = hidesToolCallFromChannelProgress(batch, toolCall);
  await emitToolExecutionStart(batch, toolCall, hideFromChannelProgress);
  const preparation = await prepareToolCall(batch, toolCall);
  if (preparation.kind === "immediate") {
    return await finalizeToolCallOutcome(
      batch,
      {
        toolCall,
        result: preparation.result,
        isError: preparation.isError,
        executionStarted: false,
        ...(preparation.errorKind ? { errorKind: preparation.errorKind } : {}),
        ...(hideFromChannelProgress ? { hideFromChannelProgress: true } : {}),
      },
      toolCall.arguments,
    );
  }
  const inputQueue = getInternalSteeringQueueObserver(batch.config.getSteeringMessages);
  const subscribeInput = inputQueue?.subscribe;
  const execution = await prepareToolCallExecution(
    preparation,
    {
      assistantMessage: batch.assistantMessage,
      pendingInput:
        inputQueue && subscribeInput
          ? {
              hasPending: (kind) =>
                kind === "wait" && inputQueue.hasPendingInput
                  ? inputQueue.hasPendingInput()
                  : inputQueue.peek().length > 0,
              subscribe: subscribeInput,
            }
          : undefined,
      toolCall: preparation.toolCall,
      settleEarlierCalls: settleEarlierToolCalls.bind(
        undefined,
        batch.toolPlan,
        preparation.toolCall,
      ),
      hasUnobservedAsyncToolResults:
        batch.hasUnobservedAsyncToolResults ||
        batch.assistantMessage.content
          .slice(0, batch.assistantMessage.content.indexOf(toolCall))
          .some((item) => item.type === "toolCall" && item.async === true),
    },
    batch.signal,
    batch.emit,
    batch.isLocalError,
    batch.config.toolInterruptions,
  );
  return execution.kind === "immediate"
    ? await finalizeExecutedToolCall(batch, preparation, execution.outcome, preparation.args)
    : { ...preparation, execution };
}

async function resolveToolCallTool(
  batch: ToolBatchContext,
  toolCall: AgentToolCall,
): Promise<ResolvedToolCallOutcome> {
  const cached = batch.resolved.get(toolCall);
  if (cached) {
    return cached;
  }
  let resolution: ResolvedToolCallOutcome;
  try {
    let tool = batch.currentContext.tools?.find((t) => t.name === toolCall.name);
    if (!tool) {
      const resolvedTool = await batch.config.resolveDeferredTool?.(
        {
          assistantMessage: batch.assistantMessage,
          toolCall,
          context: batch.currentContext,
        },
        batch.signal,
      );
      if (resolvedTool && resolvedTool.name !== toolCall.name) {
        throw new Error(
          `Deferred tool resolver returned "${resolvedTool.name}" for requested "${toolCall.name}"`,
        );
      }
      tool = resolvedTool;
    }
    resolution = { kind: "resolved", ...(tool ? { tool } : {}) };
  } catch (error) {
    if (batch.isLocalError?.(error)) {
      throw error;
    }
    resolution = { kind: "error", error };
  }
  batch.resolved.set(toolCall, resolution);
  return resolution;
}

async function prepareToolCall(
  batch: ToolBatchContext,
  toolCall: AgentToolCall,
): Promise<PreparedToolCall | ImmediateToolCallOutcome> {
  if (batch.signal?.aborted) {
    return immediateToolCallError("Operation aborted");
  }
  const repeat = batch.repeatBlocks?.get(toolCall);
  if (repeat) {
    return {
      kind: "immediate",
      isError: true,
      result: createToolRepeatStopResult(repeat, batch.config.toolRepeatState?.recovery),
    };
  }
  const validation = await validateToolCall(batch, toolCall);
  if (validation.kind === "immediate") {
    return validation;
  }
  const { args: validatedArgs } = validation;

  try {
    if (batch.config.beforeToolCall) {
      const beforeResult = await batch.config.beforeToolCall(
        {
          assistantMessage: batch.assistantMessage,
          toolCall,
          args: validatedArgs,
          context: batch.currentContext,
        },
        batch.signal,
      );
      if (batch.signal?.aborted) {
        return immediateToolCallError("Operation aborted");
      }
      if (beforeResult?.block) {
        return immediateToolCallError(beforeResult.reason || "Tool execution was blocked");
      }
    }
    if (batch.signal?.aborted) {
      return immediateToolCallError("Operation aborted");
    }
    return validation;
  } catch (error) {
    if (batch.isLocalError?.(error)) {
      throw error;
    }
    return immediateToolCallError(coerceErrorMessage(error));
  }
}

async function validateToolCall(
  batch: ToolBatchContext,
  toolCall: AgentToolCall,
): Promise<ValidatedToolCallOutcome> {
  const resolution = await resolveToolCallTool(batch, toolCall);
  if (resolution.kind === "error") {
    return immediateToolCallError(
      batch.signal?.aborted ? "Operation aborted" : coerceErrorMessage(resolution.error),
    );
  }
  const tool = resolution.tool;
  if (!tool) {
    return immediateToolCallError(`Tool ${toolCall.name} not found`, "unknown-tool");
  }

  return prepareResolvedToolCall(tool, toolCall);
}
