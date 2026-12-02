import type { AssistantMessage, ToolResultMessage } from "@openclaw/llm-core";
import { coerceErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { guardToolRepeatBatch } from "./agent-loop-repeat-batch.js";
import * as runTools from "./agent-loop-run-tools.js";
import {
  commitInputMessages,
  createStreamedSteeringConfig,
  getSteeringAtCheckpoint,
} from "./agent-loop-steering.js";
import {
  prepareToolCallExecution,
  prepareResolvedToolCall,
  launchParallelToolCalls,
  type ToolPlanState,
  type FinalizedToolCallEntry,
  type ReadyPreparedToolCall,
  type StartedToolCall,
  type PreparedToolCall,
  type ExecutedToolCallOutcome,
} from "./agent-loop-tool-execution.js";
import {
  emitToolResultMessage,
  emitToolExecutionStart,
  emitToolExecutionEnd,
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
  isPreExecutionBudgetRefusal,
  type ResolvedToolCallOutcome,
  type FinalizedToolCallOutcome,
  type ImmediateToolCallOutcome,
} from "./tool-call-outcome.js";
import { captureAgentToolInputScope } from "./tool-execution-context.js";
import {
  SIDE_EFFECT_BUDGET_CODE,
  TOOL_REPEAT_LIMIT_CODE,
  createSideEffectBudgetState,
  createSideEffectBudgetStopResult,
  createToolRepeatState,
  createToolRepeatStopResult,
  formatSideEffectBudgetStopMessage,
  formatToolRepeatStopMessage,
  DEFAULT_SIDE_EFFECT_BUDGET,
  observeSideEffectBudget,
  releaseSideEffectReservation,
  reserveSideEffectBudget,
  resetSideEffectBudgetState,
  resetToolRepeatState,
  type SideEffectBudgetState,
  type SideEffectVerdict,
  type ToolRepeatState,
  type ToolRepeatVerdict,
} from "./tool-repeat-guard.js";
import {
  appendInterruptedTurnMessage,
  createFailureMessage,
  isTurnHandoffAbort,
} from "./turn-interruption.js";
import { isActiveTurnTainted, toolResultTaintsTurn, withAssistantTurnTaint } from "./turn-taint.js";
import type {
  AgentContext,
  AgentLoopConfig,
  AgentLoopTurnUpdate,
  AgentMessage,
  AgentToolCall,
  StreamFn,
} from "./types.js";

/** Callback used by synchronous loop runners to publish agent lifecycle events. */
export type { AgentEventSink } from "./agent-stream-response.js";

/** Run a prompt-started loop and emit events through a caller-owned sink. */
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
  const budgetState = config.sideEffectBudgetState ?? createSideEffectBudgetState();
  const state = { context: { ...context, messages: [...context.messages] } };
  const promptContext = prompts.filter(isOpenClawSystemUpdateMessage);
  const inputPrompts = prompts.filter((message) => !isOpenClawSystemUpdateMessage(message));
  await emit({ type: "agent_start" });
  await emit({ type: "turn_start" });
  await commitInputMessages(inputPrompts, state.context, config, emit, newMessages, () => {
    resetToolRepeatState(repeatState);
    resetSideEffectBudgetState(budgetState);
  });
  if (inputPrompts.length > 0 && newMessages.length === 0) {
    // A drained queue batch can be cancelled while turn_start listeners settle.
    // Close without a provider call so cancelled input cannot become an empty continuation.
    await emit({ type: "agent_end", messages: [] });
    return [];
  }
  return runLoop(
    state,
    newMessages,
    { ...config, toolRepeatState: repeatState, sideEffectBudgetState: budgetState },
    signal,
    emit,
    streamFn,
    runtime,
    promptContext,
    getInternalBeforeRequest(config),
  );
}

/** Continue an existing loop context and emit only newly produced messages. */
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
  if (lastMessage.role === "assistant") {
    throw new TranscriptNotContinuableError(lastMessage.role);
  }
  return runAgentLoop([], context, config, emit, signal, streamFn, runtime);
}

/**
 * Own one replaceable context slot so this async frame does not retain earlier
 * contexts after a next-turn hook replaces them.
 */
async function runLoop(
  state: { context: AgentContext },
  newMessages: AgentMessage[],
  initialConfig: AgentLoopConfig,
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
  let turnTainted = isActiveTurnTainted(state.context.messages);
  const toolRepeatState = initialConfig.toolRepeatState ?? createToolRepeatState();
  const sideEffectBudgetState =
    initialConfig.sideEffectBudgetState ?? createSideEffectBudgetState();
  let pendingMessages: AgentMessage[] = [];
  const stopIfAborted = async (): Promise<boolean> => {
    if (!signal?.aborted) {
      return false;
    }
    if (runtime?.isLocalError?.(signal.reason)) {
      throw signal.reason;
    }
    // Persist an aborted assistant outcome so session post-processing does not
    // compact or continue from the preceding toolUse message.
    const abortedMessage = withAssistantTurnTaint(
      createFailureMessage(
        config.model,
        signal.reason instanceof Error ? signal.reason : new Error("Agent run aborted"),
        true,
      ),
      turnTainted,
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

  const commitPendingMessages = () => {
    const messagesToInject = pendingMessages;
    pendingMessages = [];
    return commitInputMessages(messagesToInject, state.context, config, emit, newMessages, () => {
      turnTainted = false;
      resetToolRepeatState(toolRepeatState);
      resetSideEffectBudgetState(sideEffectBudgetState);
    });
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

      let injectedMessage = false;
      if (pendingMessages.length > 0) {
        injectedMessage = await commitPendingMessages();
        if (!injectedMessage && !hasMoreToolCalls) {
          // The entire drained batch was cancelled before transcript commit.
          // Re-evaluate the loop instead of issuing an empty provider continuation.
          continue;
        }
      }

      if (await stopIfAborted()) {
        return newMessages;
      }

      if (prepareContinuation) {
        const prepare = prepareContinuation;
        const update = runTools.keepLoaded(await prepare(state.context), state.context);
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

      // Preparation can admit input after the previous checkpoint. Keep one drained
      // batch per request so one-at-a-time steering retains its delivery order.
      if (!injectedMessage) {
        const steering = getSteeringAtCheckpoint(config);
        pendingMessages = Array.isArray(steering) ? steering : await steering;
        await commitPendingMessages();
        if (await stopIfAborted()) {
          return newMessages;
        }
      }

      const queuedContext =
        getInternalSteeringQueueObserver(config.getSteeringMessages)?.drainContext?.() ?? [];
      if (promptContext.length > 0 || queuedContext.length > 0) {
        pendingMessages = [...promptContext, ...queuedContext];
        promptContext = [];
        await commitPendingMessages();
        if (await stopIfAborted()) {
          return newMessages;
        }
      }

      const toolPlan: ToolPlanState = { executionStarted: false };
      const streamedSteering = createStreamedSteeringConfig(config);
      const streamed = await streamAgentResponse(
        state.context,
        config,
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
            sideEffectBudgetState,
            toolPlan,
            toolCalls,
            scheduling,
            scheduling.hasUnobservedAsyncToolResults,
            runtime?.isLocalError,
          ),
        (message) => withAssistantTurnTaint(message, turnTainted),
        streamFn,
        runtime,
      );
      const { message } = streamed;

      const providerFailed = message.stopReason === "error" || message.stopReason === "aborted";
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
              sideEffectBudgetState,
              toolPlan,
              remainingToolCalls,
              undefined,
              streamed.executedIds.size > 0,
              runtime?.isLocalError,
            )
          : undefined;
      const batches = [...streamed.batches, ...(terminalToolBatch ? [terminalToolBatch] : [])];
      const executedToolBatch: ExecutedToolCallBatch | undefined = batches.length
        ? combineExecutedToolBatches(config, message, batches)
        : undefined;
      const toolResults = executedToolBatch?.messages ?? [];
      turnTainted ||= toolResults.some(toolResultTaintsTurn);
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
        const sideEffectReason = isSideEffectBudgetVerdict(executedToolBatch.repeatStop)
          ? formatSideEffectBudgetStopMessage(executedToolBatch.repeatStop)
          : undefined;
        const reason =
          sideEffectReason ?? formatToolRepeatStopMessage(executedToolBatch.repeatStop);
        const terminalMessage = {
          ...createFailureMessage(config.model, new Error(reason), false),
          errorCode: isSideEffectBudgetVerdict(executedToolBatch.repeatStop)
            ? SIDE_EFFECT_BUDGET_CODE
            : TOOL_REPEAT_LIMIT_CODE,
          content: [{ type: "text" as const, text: reason }],
        };
        state.context.messages.push(terminalMessage);
        newMessages.push(terminalMessage);
        await emit({ type: "turn_start" });
        turnOpen = true;
        await emit({ type: "message_start", message: terminalMessage });
        await emit({ type: "message_end", message: terminalMessage });
        await emit({ type: "turn_end", message: terminalMessage, toolResults: [] });
        turnOpen = false;
        await emit({ type: "agent_end", messages: newMessages });
        return newMessages;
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
        state.context = runTools.keepLoaded(nextTurnSnapshot.context, state.context);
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
        // The old owner is about to close; commit accepted steering before re-admission.
        await commitPendingMessages();
        await emit({ type: "agent_end", messages: newMessages });
        return newMessages;
      }
    }

    pendingMessages = (await config.getFollowUpMessages?.()) || [];
    if (pendingMessages.length === 0) {
      // Recheck after the awaited follow-up drain so agent_end cannot strand an accepted steer.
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
  sideEffectBudgetState: SideEffectBudgetState,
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
    sideEffectBudgetState,
    onParallelStarted: scheduling?.onParallelStarted,
    onTerminalLoop: scheduling?.onTerminalLoop,
    hasUnobservedAsyncToolResults,
    isLocalError,
    toolPlan,
    waitForPrevious: scheduling?.waitForPrevious,
  };
  if (config.toolRepeatGuard !== false) {
    const stopped = await guardToolRepeatBatch(
      batch,
      toolCalls,
      toolRepeatState,
      resolveToolCallTool,
    );
    if (stopped) {
      return stopped;
    }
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
  const sequential = config.toolExecution === "sequential" || hasSequentialToolCall;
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
  sideEffectBudgetState?: SideEffectBudgetState;
  /** Calls admitted with a pending capacity reservation still outstanding. */
  sideEffectReserved?: Set<AgentToolCall>;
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
  // Terminal side-effect budget verdict for this batch when a call was refused before execution.
  let sideEffectStopVerdict: SideEffectVerdict | undefined;

  const finalizedCalls: FinalizedToolCallOutcome[] = [];
  const messages: ToolResultMessage[] = [];
  let steeringMessages: AgentMessage[] = [];
  let cursor = 0;
  let fatal: ExecutedToolCallBatch["fatal"];

  while (cursor < toolCalls.length) {
    if (sequential && batch.toolPlan.executionStarted && !batch.signal?.aborted) {
      const steering = getSteeringAtCheckpoint(batch.config);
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
      // Sequential groups commit before preparing the next call. Parallel groups
      // prepare together, then commit in source order after their started work settles.
      try {
        while (cursor < toolCalls.length) {
          const toolCall = toolCalls[cursor++];
          if (!toolCall) {
            continue;
          }
          const entry = await prepareToolCallEntry(batch, toolCall);
          entries.push(entry);
          if (!("kind" in entry)) {
            sideEffectStopVerdict ??= budgetStopVerdictForToolCall(batch, entry);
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
        const steering = getSteeringAtCheckpoint(batch.config);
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
      // Streamed batches serialize admission until source execution begins.
      // Parallel bodies may overlap; exclusive tools retain the gate until finalization.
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
            // The body never runs after disposal; free its capacity now so a
            // later retry of the same tool is not refused on stale occupancy.
            releaseAdmittedReservation(batch, entry.toolCall);
            entry.execution.dispose();
          }
        }
      }
      for (let index = skippedIndex; index < entries.length; index++) {
        const entry = entries[index];
        if (!entry || !("kind" in entry) || startedIndices.has(index) || ordered[index]) {
          continue;
        }
        // A sequential admission failure retains preparation until its synthetic
        // transcript commits; parallel and steering skips release before outcome hooks.
        if (!sequential) {
          // Disposed before launch: free the reservation (started bodies release
          // through finalizeToolCallOutcome on settle).
          releaseAdmittedReservation(batch, entry.toolCall);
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
        // A later admission rejection cannot settle the batch before its active prefix.
        const settled = await Promise.allSettled(
          started.map(async ({ index, entry, outcome }) => settle(index, entry, await outcome)),
        );
        started = [];
        fatal = mergeRejectedToolOutcomes(fatal, settled);
      }
      try {
        for (const finalized of ordered) {
          if (finalized) {
            messages.push(await emitToolResultMessage(finalized, batch.emit));
            finalizedCalls.push(finalized);
          }
        }
      } catch (error) {
        fatal = mergeToolExecutionFailure(fatal, error);
        throw error;
      }
    } catch (error) {
      thrown = mergeToolExecutionFailure(fatal, error);
    } finally {
      // A local persistence failure cannot release another accepted tool while it still runs.
      thrown =
        (await drainToolCallGroup(
          started,
          entries,
          thrown ?? fatal,
          async ({ index, entry }, outcome) => {
            const finalized = await settle(index, entry, outcome);
            messages.push(await emitToolResultMessage(finalized, batch.emit));
            finalizedCalls.push(finalized);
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

  // Steering accepted while tools ran must outrank the stop hook in either mode.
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
      messages.push(await emitToolResultMessage(finalized, batch.emit));
      finalizedCalls.push(finalized);
    }
  } catch (error) {
    throw mergeToolExecutionFailure(fatal, error).error;
  }

  // Only a settled successful occupancy makes budget exhaustion terminal.
  // If the admitted call failed (details.ok=false), settlement released its
  // reservation without spending budget, so the model must keep the promised
  // recovery opportunity instead of the batch ending on a refusal verdict
  // recorded before execution (#204076 P2).
  if (sideEffectStopVerdict && finalizedCalls.length > 0) {
    // Mixed-batch continuation (#204076 revision-5 P2): a budget refusal for
    // one tool must not end the turn when OTHER tools in the same batch
    // produced results the model still needs. "Unrelated" means a settled call
    // whose tool differs from the refused target: refusals and completions OF
    // THE REFUSED TOOL itself still count toward termination (the alternating
    // two-tools-with-one-completion case must remain terminal), while an
    // independent read/write settles normally so the model can use it.
    // The refusal verdict's completedCount snapshot was taken before the
    // settled calls charged their completions; read the authoritative count
    // after settlement so a failed admitted call does not become terminal.
    // Exhaustion must be measured against the tool's DECLARED cap, not merely
    // `completedCount > 0`: a numeric capacity of two that settles one success
    // and one failure still has a free slot, so ending the turn here would
    // strand the promised legitimate retry (#204076 revision-4 P2).
    const resolution = [...batch.resolved.entries()].find(
      ([toolCall]) => toolCall.name === sideEffectStopVerdict.toolName,
    )?.[1];
    const budgetTool =
      resolution?.kind === "resolved"
        ? resolution.tool
        : batch.currentContext.tools?.find((tool) => tool.name === sideEffectStopVerdict.toolName);
    const declaredCap =
      typeof budgetTool?.sideEffect === "number"
        ? budgetTool.sideEffect
        : budgetTool?.sideEffect === true
          ? DEFAULT_SIDE_EFFECT_BUDGET
          : undefined;
    const completedCount = batch.sideEffectBudgetState?.counts.get(sideEffectStopVerdict.toolName) ?? 0;
    const unrelatedWorkSettled = finalizedCalls.some(
      (finalized) =>
        finalized.toolCall.name !== sideEffectStopVerdict.toolName &&
        !isPreExecutionBudgetRefusal(finalized),
    );
    if (
      !unrelatedWorkSettled &&
      completedCount > 0 &&
      declaredCap !== undefined &&
      completedCount >= declaredCap
    ) {
      batch.onTerminalLoop?.();
      return {
        messages,
        steeringMessages,
        terminalToolCallIds: finalizedCalls.map((f) => f.toolCall.id),
        terminate: true,
        // P3: carry the authoritative settled completion count into the stop
        // verdict so the model-facing message reports real effects, not the
        // stale pre-execution snapshot recorded at admission.
        repeatStop: {
          ...sideEffectStopVerdict,
          completedCount,
          count: completedCount,
        },
        ...(fatal ? { fatal } : {}),
      };
    }
  }
  return {
    messages,
    steeringMessages,
    ...resolveToolBatchTermination(finalizedCalls),
    ...(fatal ? { fatal } : {}),
  };
}

type ValidatedToolCallOutcome = PreparedToolCall | ImmediateToolCallOutcome;

/** Narrow a batch stop verdict to the completed-effect budget shape (#204076). */
function isSideEffectBudgetVerdict(
  verdict: ToolRepeatVerdict | (SideEffectVerdict & { count: number }),
): verdict is SideEffectVerdict & { count: number } {
  return typeof (verdict as { completedCount?: unknown }).completedCount === "number";
}

/**
 * Returns the side-effect budget verdict for a finalized call that was refused
 * before execution because its tool's completed-effect budget was spent.
 */
function budgetStopVerdictForToolCall(
  batch: ToolBatchContext,
  finalized: FinalizedToolCallOutcome,
): SideEffectVerdict | undefined {
  if (!batch.sideEffectBudgetState || finalized.executionStarted) {
    return undefined;
  }
  const block = finalized.result.details as { deniedReason?: unknown } | undefined;
  if (block?.deniedReason !== SIDE_EFFECT_BUDGET_CODE) {
    return undefined;
  }
  return (
    observeSideEffectBudget(batch.sideEffectBudgetState, finalized.toolCall, undefined) ?? {
      kind: "stop",
      toolCallId: finalized.toolCall.id,
      toolName: finalized.toolCall.name,
      completedCount: batch.sideEffectBudgetState.counts.get(finalized.toolCall.name) ?? 0,
    }
  );
}

/** Free an outstanding side-effect capacity reservation for a call that will
 * never settle through the outcome path (steered away or disposed unstarted). */
function releaseAdmittedReservation(batch: ToolBatchContext, toolCall: AgentToolCall): void {
  if (batch.sideEffectReserved?.delete(toolCall) && batch.sideEffectBudgetState) {
    releaseSideEffectReservation(batch.sideEffectBudgetState, toolCall.name);
  }
}

async function prepareToolCallEntry(
  batch: ToolBatchContext,
  toolCall: AgentToolCall,
): Promise<FinalizedToolCallEntry> {
  const hideFromChannelProgress = hidesToolCallFromChannelProgress(batch, toolCall);
  // Completed-effect budget admission happens per call immediately before this
  // call starts, so several calls to the same opted-in tool in one assistant
  // message cannot all pass a batch-level pre-check and exceed the cap.
  if (batch.sideEffectBudgetState) {
    const resolution = await resolveToolCallTool(batch, toolCall);
    const budgetVerdict = observeSideEffectBudget(
      batch.sideEffectBudgetState,
      toolCall,
      resolution.kind === "resolved" ? resolution.tool : undefined,
    );
    if (budgetVerdict) {
      batch.config.onSideEffectBudget?.(budgetVerdict);
      const stopResult = createSideEffectBudgetStopResult(budgetVerdict);
      await emitToolExecutionStart(batch, toolCall, hideFromChannelProgress);
      return await finalizeToolCallOutcome(
        batch,
        {
          toolCall,
          result: stopResult,
          isError: true,
          executionStarted: false,
          ...(hideFromChannelProgress ? { hideFromChannelProgress: true } : {}),
        },
        toolCall.arguments,
      );
    }
    // Admitted calls occupy capacity (pending) until they settle or are freed:
    // a parallel group prepares every call before any body completes, so
    // completions alone under-count occupancy (#204076 P1). Started bodies
    // release via finalizeToolCallOutcome's reservation-aware charge; skipped
    // and disposed entries free via releaseAdmittedReservation below.
    if (
      reserveSideEffectBudget(
        batch.sideEffectBudgetState,
        toolCall.name,
        resolution.kind === "resolved" ? resolution.tool : undefined,
      ) !== undefined
    ) {
      (batch.sideEffectReserved ??= new Set()).add(toolCall);
    }
  }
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
          ? { hasPending: () => inputQueue.peek().length > 0, subscribe: subscribeInput }
          : undefined,
      toolCall: preparation.toolCall,
      loadTool: (tool) => runTools.load(batch.currentContext, tool),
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
      // Keep execution and lifecycle/audit identity aligned with the original model call.
      if (resolvedTool && resolvedTool.name !== toolCall.name) {
        throw new Error(
          `Deferred tool resolver returned "${resolvedTool.name}" for requested "${toolCall.name}"`,
        );
      }
      tool = runTools.append(batch.currentContext, resolvedTool);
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
    return { kind: "immediate", isError: true, result: createToolRepeatStopResult(repeat) };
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

/* oxlint-disable max-lines -- TODO: split this grandfathered oversized file. */
