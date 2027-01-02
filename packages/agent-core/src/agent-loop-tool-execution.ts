import type { AgentEventSink, ExecutedToolCallBatch } from "./agent-stream-response.js";
import {
  getInternalToolExecutionPreparer,
  type InternalToolExecutionPreparation,
} from "./internal-hooks.js";
import type { AgentCoreStreamRuntimeDeps } from "./runtime-deps.js";
import { mergeToolExecutionFailure } from "./tool-batch-completion.js";
import {
  createErrorToolResult,
  immediateToolArgumentValidationError,
  immediateToolPreparationError,
  createToolExecutionErrorResult,
  type FinalizedToolCallOutcome,
  type ImmediateToolCallOutcome,
} from "./tool-call-outcome.js";
import {
  type AgentToolExecutionContext,
  runWithAgentToolExecutionContext,
} from "./tool-execution-context.js";
import { USER_TOOL_INTERRUPTION_MESSAGE, type ToolInterruptions } from "./tool-interruption.js";
import type { AgentTool, AgentToolCall, AgentToolResult } from "./types.js";
import { validateToolArguments } from "./validation.js";

export type PreparedToolCall = {
  kind: "prepared";
  toolCall: AgentToolCall;
  tool: AgentTool;
  args: unknown;
};

export function prepareResolvedToolCall(
  tool: AgentTool,
  toolCall: AgentToolCall,
): PreparedToolCall | ImmediateToolCallOutcome {
  let preparedToolCall: AgentToolCall;
  try {
    const preparedArguments = tool.prepareArguments
      ? tool.prepareArguments(toolCall.arguments)
      : toolCall.arguments;
    preparedToolCall =
      preparedArguments === toolCall.arguments
        ? toolCall
        : {
            ...toolCall,
            // SAFETY: The validator below checks this value before returning execution arguments.
            arguments: preparedArguments as Record<string, unknown>,
          };
  } catch (error) {
    return immediateToolPreparationError(error);
  }

  let validatedArgs: unknown;
  try {
    validatedArgs = validateToolArguments(tool, preparedToolCall);
  } catch (error) {
    return immediateToolArgumentValidationError(error);
  }
  return { kind: "prepared", toolCall, tool, args: validatedArgs };
}

export type ExecutedToolCallOutcome = {
  result: AgentToolResult<unknown>;
  isError: boolean;
  executionStarted: boolean;
  callerCancelled?: true;
};

export type ReadyToolCallExecution = {
  kind: "ready";
  args: unknown;
  execute: (onImplementationStart?: () => void) => Promise<ExecutedToolCallOutcome>;
  dispose: () => void;
};

export type PreparedToolCallExecution =
  | { kind: "immediate"; outcome: ExecutedToolCallOutcome }
  | ReadyToolCallExecution;

export function interruptedResult(
  result?: AgentToolResult<unknown>,
  text = USER_TOOL_INTERRUPTION_MESSAGE,
): AgentToolResult<unknown> {
  return {
    content: [...(result?.content ?? []), { type: "text", text }],
    details: { status: "interrupted", reason: "user_steer", partialResult: result?.details },
  };
}

export async function prepareToolCallExecution(
  prepared: PreparedToolCall,
  executionContext: AgentToolExecutionContext,
  runSignal: AbortSignal | undefined,
  emit: AgentEventSink,
  isLocalError?: AgentCoreStreamRuntimeDeps["isLocalError"],
  interruptions?: ToolInterruptions,
): Promise<PreparedToolCallExecution> {
  const canInterrupt = prepared.tool.interruptible;
  const interruption = interruptions?.register(prepared.toolCall, Boolean(canInterrupt), runSignal);
  const signal = interruption?.signal ?? runSignal;
  const updateEvents: Promise<void>[] = [];
  let acceptingUpdates = true;
  let pendingInput = executionContext.pendingInput;
  const inputSubscriptions = new Set<() => void>();
  const scopedExecutionContext: AgentToolExecutionContext = {
    ...executionContext,
    pendingInput: pendingInput
      ? {
          hasPending: (kind) =>
            acceptingUpdates && !signal?.aborted && pendingInput?.hasPending(kind) === true,
          subscribe: (listener) => {
            if (!acceptingUpdates || signal?.aborted || !pendingInput) {
              return () => {};
            }
            const unsubscribe = pendingInput.subscribe(() => {
              if (acceptingUpdates && !signal?.aborted) {
                listener();
              }
            });
            const release = () => {
              inputSubscriptions.delete(release);
              unsubscribe();
            };
            inputSubscriptions.add(release);
            return release;
          },
        }
      : undefined,
  };
  const closeUpdates = () => {
    interruption?.dispose();
    acceptingUpdates = false;
    scopedExecutionContext.pendingInput = undefined;
    scopedExecutionContext.settleEarlierCalls = undefined;
    pendingInput = undefined;
    for (const release of inputSubscriptions) {
      release();
    }
  };
  const onUpdate = (partialResult: AgentToolResult<unknown>) => {
    if (!acceptingUpdates) {
      return;
    }
    updateEvents.push(
      Promise.resolve(
        emit({
          type: "tool_execution_update",
          toolCallId: prepared.toolCall.id,
          toolName: prepared.toolCall.name,
          args: prepared.toolCall.arguments,
          partialResult,
          ...(prepared.tool.hideFromChannelProgress === true
            ? { hideFromChannelProgress: true }
            : {}),
        }),
      ),
    );
  };
  const finishUpdates = async (
    primary?: ExecutedToolCallBatch["fatal"],
    disposeSource?: () => void,
  ) => {
    let failure: ExecutedToolCallBatch["fatal"];
    try {
      closeUpdates();
    } catch (error) {
      failure = mergeToolExecutionFailure(primary, error);
    }
    for (const update of await Promise.allSettled(updateEvents)) {
      if (update.status === "rejected") {
        failure = mergeToolExecutionFailure(failure ?? primary, update.reason);
      }
    }
    try {
      disposeSource?.();
    } catch (error) {
      failure = mergeToolExecutionFailure(failure ?? primary, error);
    }
    if (failure) {
      throw failure.error;
    }
  };
  const readyExecution = (
    args: unknown,
    run: (onImplementationStart: () => void) => Promise<AgentToolResult<unknown>>,
    disposeSource: () => void = () => {},
  ): ReadyToolCallExecution => {
    let disposed = false;
    const dispose = () => {
      if (!disposed) {
        disposed = true;
        closeUpdates();
        disposeSource();
      }
    };
    return {
      kind: "ready",
      args,
      dispose,
      async execute(onImplementationStart) {
        let executionStarted = false;
        let implementationStartError: { error: unknown } | undefined;
        let executionFailure: ExecutedToolCallBatch["fatal"];
        try {
          if (signal?.aborted) {
            return {
              result: interruption?.interrupted
                ? interruptedResult()
                : createErrorToolResult("Operation aborted"),
              isError: true,
              executionStarted: false,
            };
          }
          try {
            interruption?.ready(
              canInterrupt === true || (typeof canInterrupt === "function" && canInterrupt(args)),
              args,
              pendingInput,
            );
            const result = await run(() => {
              try {
                onImplementationStart?.();
              } catch (error) {
                implementationStartError = { error };
                throw error;
              }
              executionStarted = true;
            });
            if (implementationStartError) {
              throw implementationStartError.error;
            }
            return interruption?.interrupted
              ? {
                  result: interruptedResult(result),
                  isError: true,
                  executionStarted,
                  callerCancelled: true,
                }
              : { result, isError: false, executionStarted };
          } catch (error) {
            executionFailure = { error: implementationStartError?.error ?? error };
            if (implementationStartError) {
              throw implementationStartError.error;
            }
            if (isLocalError?.(error)) {
              throw error;
            }
            return {
              result: interruption?.interrupted
                ? interruptedResult()
                : createToolExecutionErrorResult(error),
              isError: true,
              executionStarted,
              ...(executionStarted &&
              (interruption?.interrupted || (signal?.aborted && error === signal.reason))
                ? { callerCancelled: true }
                : {}),
            };
          }
        } catch (error) {
          executionFailure = { error };
          throw error;
        } finally {
          await finishUpdates(executionFailure, dispose);
        }
      },
    };
  };
  const runInExecutionContext = <T>(run: () => T): T =>
    runWithAgentToolExecutionContext(scopedExecutionContext, () =>
      interruption ? interruption.run(run) : run(),
    );
  const preparer = getInternalToolExecutionPreparer(prepared.tool);

  if (!preparer) {
    return readyExecution(prepared.args, async (onImplementationStart) => {
      if (signal?.aborted) {
        throw signal.reason ?? new Error("Operation aborted");
      }
      return await runInExecutionContext(() => {
        onImplementationStart();
        return prepared.tool.execute(
          prepared.toolCall.id,
          // SAFETY: prepareToolCall validated these arguments against this exact tool's schema.
          prepared.args as never,
          signal,
          onUpdate,
        );
      });
    });
  }

  let internalPreparation: InternalToolExecutionPreparation;
  try {
    internalPreparation = await runInExecutionContext(() =>
      preparer({
        toolCallId: prepared.toolCall.id,
        args: prepared.args,
        ...(signal ? { signal } : {}),
        onUpdate,
      }),
    );
  } catch (error) {
    await finishUpdates({ error });
    if (isLocalError?.(error)) {
      throw error;
    }
    return {
      kind: "immediate",
      outcome: {
        result: interruption?.interrupted
          ? interruptedResult()
          : createToolExecutionErrorResult(error),
        isError: true,
        executionStarted: false,
      },
    };
  }

  if (internalPreparation.kind === "immediate") {
    await finishUpdates(
      internalPreparation.outcome.kind === "error"
        ? { error: internalPreparation.outcome.error }
        : undefined,
      () => internalPreparation.dispose(),
    );
    if (
      internalPreparation.outcome.kind === "error" &&
      isLocalError?.(internalPreparation.outcome.error)
    ) {
      throw internalPreparation.outcome.error;
    }
    return {
      kind: "immediate",
      outcome: interruption?.interrupted
        ? {
            result: interruptedResult(
              internalPreparation.outcome.kind === "result"
                ? internalPreparation.outcome.result
                : undefined,
            ),
            isError: true,
            executionStarted: false,
          }
        : internalPreparation.outcome.kind === "result"
          ? {
              result: internalPreparation.outcome.result,
              isError: internalPreparation.outcome.isError,
              executionStarted: false,
            }
          : {
              result: createToolExecutionErrorResult(internalPreparation.outcome.error),
              isError: true,
              executionStarted: false,
            },
    };
  }

  const readyPreparation = internalPreparation;
  return readyExecution(
    readyPreparation.args,
    (onImplementationStart) =>
      runInExecutionContext(() => readyPreparation.execute(onImplementationStart)),
    readyPreparation.dispose,
  );
}

export type ToolPlanState = {
  executionStarted: boolean;
  recoveringRepeat?: true;
  launches: Array<{ toolCall: AgentToolCall; settled: Promise<void> }>;
};

export async function settleEarlierToolCalls(
  toolPlan: ToolPlanState,
  toolCall: AgentToolCall,
): Promise<boolean> {
  const index = toolPlan.launches.findIndex((launch) => launch.toolCall === toolCall);
  const earlier = toolPlan.launches.slice(0, index === -1 ? undefined : index);
  await Promise.all(earlier.map((launch) => launch.settled));
  return earlier.length > 0;
}

export type ReadyPreparedToolCall = PreparedToolCall & { execution: ReadyToolCallExecution };

export type FinalizedToolCallEntry = FinalizedToolCallOutcome | ReadyPreparedToolCall;

export type StartedToolCall = {
  index: number;
  entry: ReadyPreparedToolCall;
  outcome: Promise<ExecutedToolCallOutcome>;
};

type ParallelToolCallLaunches = {
  started: StartedToolCall[];
  completed: Array<Omit<StartedToolCall, "outcome"> & { outcome: ExecutedToolCallOutcome }>;
  rejected?: { index: number; error: unknown };
};

export async function launchParallelToolCalls(
  entries: FinalizedToolCallEntry[],
  toolPlan: ToolPlanState,
): Promise<ParallelToolCallLaunches> {
  const ready = entries.flatMap((entry, index) => ("kind" in entry ? [{ entry, index }] : []));
  const result: ParallelToolCallLaunches = { started: [], completed: [] };
  const preparations: Promise<void>[] = [];
  const reject = (index: number, error: unknown) => {
    result.rejected = {
      index: result.rejected?.index ?? index,
      error: mergeToolExecutionFailure(result.rejected, error).error,
    };
  };
  let cursor = 0;
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const launchNext = () => {
    const current = ready[cursor++];
    if (!current || result.rejected) {
      finish();
      return;
    }
    let resolvePreparation = () => {};
    preparations.push(
      new Promise<void>((resolve) => {
        resolvePreparation = resolve;
      }),
    );
    const launchState: { outcome?: Promise<ExecutedToolCallOutcome> } = {};
    let started = false;
    const onStart = () => {
      started = true;
      resolvePreparation();
      toolPlan.executionStarted = true;
      if (launchState.outcome) {
        result.started.push({ ...current, outcome: launchState.outcome });
      }
      queueMicrotask(launchNext);
    };
    const outcome = current.entry.execution.execute(onStart);
    launchState.outcome = outcome;
    toolPlan.launches.push({
      toolCall: current.entry.toolCall,
      settled: outcome.then(
        () => {},
        () => {},
      ),
    });
    if (started) {
      result.started.push({ ...current, outcome });
    }
    void outcome.then(
      (completed) => {
        resolvePreparation();
        if (!started) {
          result.completed.push({ ...current, outcome: completed });
          queueMicrotask(launchNext);
        }
      },
      (error: unknown) => {
        resolvePreparation();
        reject(current.index, error);
        finish();
      },
    );
  };
  launchNext();
  await done;
  await Promise.all(preparations);
  return result;
}
