import type { AssistantMessage } from "@openclaw/llm-core";
import { coerceErrorMessage } from "@openclaw/normalization-core/error-coercion";
import type {
  ExecutedToolCallOutcome,
  PreparedToolCall,
  ReadyPreparedToolCall,
} from "./agent-loop-tool-execution.js";
import {
  emitToolExecutionEnd,
  emitToolExecutionStart,
  type AgentEventSink,
} from "./agent-stream-response.js";
import { ToolArgumentValidationError } from "./errors.js";
import { SIDE_EFFECT_BUDGET_CODE } from "./tool-repeat-guard.js";
import {
  copyInternalToolResultState,
  getInternalToolResultContentSource,
  type ObservedToolResultContentSource,
} from "./internal-hooks.js";
import type { AgentCoreStreamRuntimeDeps } from "./runtime-deps.js";
import {
  appendToolRepeatNote,
  observeSideEffectCompletion,
  releaseSideEffectReservation,
  type SideEffectBudgetState,
  type ToolRepeatVerdict,
} from "./tool-repeat-guard.js";
import type {
  AgentContext,
  AgentLoopConfig,
  AgentTool,
  AgentToolCall,
  AgentToolResult,
  ToolPreExecutionErrorKind,
} from "./types.js";

type ToolOutcomeContext = {
  assistantMessage: AssistantMessage;
  currentContext: AgentContext;
  config: Pick<AgentLoopConfig, "afterToolCall" | "afterToolOutcome">;
  isLocalError?: AgentCoreStreamRuntimeDeps["isLocalError"];
  signal: AbortSignal | undefined;
  repeatNotes?: readonly ToolRepeatVerdict[];
  resolved?: ReadonlyMap<AgentToolCall, ResolvedToolCallOutcome>;
  sideEffectBudgetState?: SideEffectBudgetState;
  /** Calls admitted with a pending capacity reservation still outstanding. */
  sideEffectReserved?: Set<AgentToolCall>;
};

export type ResolvedToolCallOutcome =
  | { kind: "resolved"; tool?: AgentTool }
  | { kind: "error"; error: unknown };

export function hidesToolCallFromChannelProgress(
  batch: {
    currentContext: AgentContext;
    resolved: ReadonlyMap<AgentToolCall, ResolvedToolCallOutcome>;
  },
  toolCall: AgentToolCall,
): boolean {
  const resolution = batch.resolved.get(toolCall);
  const tool =
    resolution?.kind === "resolved"
      ? resolution.tool
      : batch.currentContext.tools?.find((candidate) => candidate.name === toolCall.name);
  return tool?.hideFromChannelProgress === true;
}

export type FinalizedToolCallOutcome = {
  toolCall: AgentToolCall;
  result: AgentToolResult<unknown>;
  isError: boolean;
  executionStarted: boolean;
  errorKind?: ToolPreExecutionErrorKind;
  hideFromChannelProgress?: boolean;
  resultContentSource?: ObservedToolResultContentSource;
};

function applyToolResultUpdate(
  result: AgentToolResult<unknown>,
  update: Partial<AgentToolResult<unknown>>,
): AgentToolResult<unknown> {
  // Classification-only hooks must retain tool-owned outcome identity.
  return update.content === undefined &&
    update.details === undefined &&
    update.terminate === undefined
    ? result
    : copyInternalToolResultState(result, {
        ...result,
        content: update.content ?? result.content,
        details: update.details ?? result.details,
        terminate: update.terminate ?? result.terminate,
      });
}

export async function finalizeExecutedToolCall(
  batch: ToolOutcomeContext,
  prepared: PreparedToolCall,
  executed: ExecutedToolCallOutcome,
  finalArgs: unknown,
): Promise<FinalizedToolCallOutcome> {
  let result = executed.result;
  let isError = executed.isError;

  if (executed.executionStarted && batch.config.afterToolCall) {
    try {
      const afterResult = await batch.config.afterToolCall(
        {
          assistantMessage: batch.assistantMessage,
          toolCall: prepared.toolCall,
          args: finalArgs,
          result,
          isError,
          context: batch.currentContext,
        },
        batch.signal,
      );
      if (afterResult) {
        result = applyToolResultUpdate(result, afterResult);
        isError = afterResult.isError ?? isError;
      }
    } catch (error) {
      if (batch.isLocalError?.(error)) {
        throw error;
      }
      result = createErrorToolResult(coerceErrorMessage(error));
      isError = true;
    }
  }

  return await finalizeToolCallOutcome(
    batch,
    {
      toolCall: prepared.toolCall,
      result,
      isError,
      executionStarted: executed.executionStarted,
      ...(prepared.tool.hideFromChannelProgress === true ? { hideFromChannelProgress: true } : {}),
      ...(executed.executionStarted && !executed.callerCancelled
        ? resolveToolResultContentSource(prepared.tool, executed.result)
        : {}),
    },
    finalArgs,
  );
}

export async function completeStartedToolCall(
  batch: ToolOutcomeContext & { emit: AgentEventSink },
  entry: ReadyPreparedToolCall,
  outcome: ExecutedToolCallOutcome,
  sequential: boolean,
): Promise<FinalizedToolCallOutcome> {
  try {
    const finalized = await finalizeExecutedToolCall(batch, entry, outcome, entry.execution.args);
    if (sequential) {
      entry.execution.dispose();
    }
    await emitToolExecutionEnd(finalized, batch);
    return finalized;
  } finally {
    entry.execution.dispose();
  }
}

/** True when this finalized call was refused before execution by the
 * completed-effect budget (deniedReason envelope, no execution started). */
export function isPreExecutionBudgetRefusal(finalized: FinalizedToolCallOutcome): boolean {
  if (finalized.executionStarted) {
    return false;
  }
  const details = finalized.result.details as { deniedReason?: unknown } | undefined;
  return details?.deniedReason === SIDE_EFFECT_BUDGET_CODE;
}

export async function finalizeToolCallOutcome(
  batch: ToolOutcomeContext,
  finalized: FinalizedToolCallOutcome,
  args: unknown,
): Promise<FinalizedToolCallOutcome> {
  let outcome = finalized;
  if (batch.config.afterToolOutcome) {
    try {
      const afterResult = await batch.config.afterToolOutcome(
        {
          assistantMessage: batch.assistantMessage,
          toolCall: finalized.toolCall,
          args,
          result: finalized.result,
          isError: finalized.isError,
          executionStarted: finalized.executionStarted,
          ...(finalized.errorKind ? { errorKind: finalized.errorKind } : {}),
          context: batch.currentContext,
        },
        batch.signal,
      );
      if (afterResult) {
        outcome = {
          ...finalized,
          result: applyToolResultUpdate(finalized.result, afterResult),
          isError: afterResult.isError ?? finalized.isError,
        };
      }
    } catch (error) {
      if (batch.isLocalError?.(error)) {
        throw error;
      }
      const errorResult = createErrorToolResult(coerceErrorMessage(error));
      outcome = {
        ...finalized,
        result: {
          ...errorResult,
          ...(finalized.result.terminate === undefined
            ? {}
            : { terminate: finalized.result.terminate }),
        },
        isError: true,
      };
    }
  }
  // Convert any outstanding admission reservation into settled accounting:
  // the pending unit is always released, and a successful execution below
  // additionally spends one completed-effect unit. Failures release without
  // charging so a corrected retry stays within capacity (#204076 P1).
  if (batch.sideEffectReserved?.delete(finalized.toolCall) && batch.sideEffectBudgetState) {
    releaseSideEffectReservation(batch.sideEffectBudgetState, finalized.toolCall.name);
  }
  if (batch.sideEffectBudgetState && outcome.executionStarted) {
    const cached = batch.resolved?.get(finalized.toolCall);
    observeSideEffectCompletion(
      batch.sideEffectBudgetState,
      finalized.toolCall.name,
      cached?.kind === "resolved" ? cached.tool : undefined,
      { details: outcome.result.details },
      outcome.isError,
    );
  }

  const note = batch.repeatNotes?.find((entry) => entry.toolCallId === outcome.toolCall.id);
  return note ? { ...outcome, result: appendToolRepeatNote(outcome.result, note) } : outcome;
}

export type ImmediateToolCallOutcome = {
  kind: "immediate";
  result: AgentToolResult<unknown>;
  isError: boolean;
  errorKind?: ToolPreExecutionErrorKind;
};

export function immediateToolCallError(
  message: string,
  errorKind?: ToolPreExecutionErrorKind,
): ImmediateToolCallOutcome {
  return {
    kind: "immediate",
    result: createErrorToolResult(message),
    isError: true,
    ...(errorKind ? { errorKind } : {}),
  };
}

export function immediateToolArgumentValidationError(error: unknown): ImmediateToolCallOutcome {
  return immediateToolCallError(coerceErrorMessage(error), "argument-validation");
}

/** Classify only preparation rejections, not generic or execution failures. */
export function immediateToolPreparationError(error: unknown): ImmediateToolCallOutcome {
  return error instanceof ToolArgumentValidationError
    ? immediateToolArgumentValidationError(error)
    : immediateToolCallError(coerceErrorMessage(error));
}

/**
 * An executed call's source comes from its tool declaration, or from the raw
 * result/error mark a dispatcher (Tool Search, Code Mode) sets for nested calls.
 */
function resolveToolResultContentSource(
  tool: Pick<AgentTool, "resultContentSource">,
  result: object,
): Pick<FinalizedToolCallOutcome, "resultContentSource"> {
  const resultContentSource =
    tool.resultContentSource ?? getInternalToolResultContentSource(result);
  return resultContentSource ? { resultContentSource } : {};
}

export function createToolExecutionErrorResult(error: unknown): AgentToolResult<unknown> {
  const result = createErrorToolResult(coerceErrorMessage(error));
  return typeof error === "object" && error !== null
    ? copyInternalToolResultState(error, result)
    : result;
}

export function createErrorToolResult(
  message: string,
  details: unknown = {},
): AgentToolResult<unknown> {
  return {
    content: [{ type: "text", text: message }],
    details,
  };
}

const STEERING_TOOL_SKIP_MESSAGE = "Skipped to process an incoming message.";
const TOOL_ADMISSION_FAILURE_MESSAGE = "Tool execution was blocked before launch.";
const TOOL_ADMISSION_FAILURE_DETAILS = {
  status: "blocked",
  deniedReason: "tool-admission",
} as const;

export async function completeUnstartedToolCall(
  batch: ToolOutcomeContext & { emit: AgentEventSink },
  toolCall: AgentToolCall,
  options: {
    args?: unknown;
    reason?: "admission" | "steering";
    startEmitted?: boolean;
    hideFromChannelProgress?: boolean;
  } = {},
): Promise<FinalizedToolCallOutcome> {
  const { hideFromChannelProgress = false } = options;
  if (!options.startEmitted) {
    await emitToolExecutionStart(batch, toolCall, hideFromChannelProgress);
  }
  const finalized = await finalizeToolCallOutcome(
    batch,
    {
      toolCall,
      result: createErrorToolResult(
        options.reason === "admission"
          ? TOOL_ADMISSION_FAILURE_MESSAGE
          : options.reason === "steering"
            ? STEERING_TOOL_SKIP_MESSAGE
            : "Operation aborted",
        options.reason === "admission"
          ? TOOL_ADMISSION_FAILURE_DETAILS
          : options.reason === "steering"
            ? { status: "skipped", deniedReason: "steering" }
            : undefined,
      ),
      isError: true,
      executionStarted: false,
      ...(hideFromChannelProgress ? { hideFromChannelProgress: true } : {}),
    },
    "args" in options ? options.args : toolCall.arguments,
  );
  await emitToolExecutionEnd(finalized, batch);
  return finalized;
}
