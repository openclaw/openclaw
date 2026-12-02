/**
 * Arguments-only repeat guard. It compares each model tool call with the call
 * before it: name plus canonical arguments, never the outcome. The third
 * identical call gets one redirect note; the twentieth is blocked. A wholly
 * blocked batch ends the turn with `tool_repeat_limit`. Polling tools declare `repeatable` and
 * skip the check; a dispatcher declares its targets' declarations, so a poll
 * through it is exempt exactly as a direct one. Committed user input resets the streak.
 */
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { prepareDispatchArguments, readDispatchCall } from "./dispatch-call.js";
import { copyInternalToolResultState } from "./internal-hooks.js";
import type { AgentTool, AgentToolCall, AgentToolResult, ToolRepeatable } from "./types.js";

export const TOOL_REPEAT_LIMIT_CODE = "tool_repeat_limit";
export const TOOL_REPEAT_NOTE_AT = 3;
export const TOOL_REPEAT_STOP_AT = 20;

export const SIDE_EFFECT_BUDGET_CODE = "side_effect_budget";

/** @internal Streak for one accepted user input, kept across Agent.continue() retries. */
export type ToolRepeatState = { key?: string; count: number };

/**
 * Successful side-effecting completions per opted-in tool name, for one
 * accepted user input. Keyed by tool name only (not arguments) so distinct
 * payloads cannot evade the budget, and independent of the consecutive streak
 * so alternating call signatures cannot reset it.
 */
export type SideEffectBudgetState = {
  counts: Map<string, number>;
  /** Admitted-but-not-yet-settled side-effect executions per tool. Charged at
   * admission and released when the call settles, so a parallel batch (which
   * prepares every call before any body launches) cannot admit more calls of
   * one target than its declared capacity. */
  pending: Map<string, number>;
};

export type SideEffectVerdict = {
  kind: "stop";
  toolCallId: string;
  toolName: string;
  completedCount: number;
};

/** Default successful side-effecting completions allowed per tool per user input. */
export const DEFAULT_SIDE_EFFECT_BUDGET = 1;


export type ToolRepeatVerdict = {
  kind: "note" | "stop";
  toolCallId: string;
  toolName: string;
  count: number;
};

export function createToolRepeatState(): ToolRepeatState {
  return { count: 0 };
}

export function resetToolRepeatState(state: ToolRepeatState): void {
  state.key = undefined;
  state.count = 0;
}

export function reserveSideEffectBudget(
  state: SideEffectBudgetState,
  toolName: string,
  tool: AgentTool | undefined,
): number | undefined {
  if (!tool || (tool.sideEffect !== true && typeof tool.sideEffect !== "number")) {
    return undefined;
  }
  const budget = typeof tool.sideEffect === "number" ? tool.sideEffect : DEFAULT_SIDE_EFFECT_BUDGET;
  const occupied = (state.counts.get(toolName) ?? 0) + (state.pending.get(toolName) ?? 0);
  // Admission itself refuses once completed + pending occupancy meets the
  // declared cap: a parallel batch prepares every call before any body
  // completes, so only an admission-time refusal caps the blast radius.
  if (occupied >= budget) {
    return undefined;
  }
  state.pending.set(toolName, (state.pending.get(toolName) ?? 0) + 1);
  return occupied + 1;
}

export function releaseSideEffectReservation(state: SideEffectBudgetState, toolName: string): void {
  const remaining = (state.pending.get(toolName) ?? 1) - 1;
  if (remaining <= 0) {
    state.pending.delete(toolName);
  } else {
    state.pending.set(toolName, remaining);
  }
}

export function createSideEffectBudgetState(): SideEffectBudgetState {
  return { counts: new Map(), pending: new Map() };
}

export function resetSideEffectBudgetState(state: SideEffectBudgetState): void {
  state.counts.clear();
  state.pending.clear();
}

function readArgument(args: unknown, name: string): unknown {
  return typeof args === "object" && args !== null ? Reflect.get(args, name) : undefined;
}

function isRepeatable(repeatable: ToolRepeatable | undefined, args: unknown): boolean {
  if (repeatable === true) {
    return true;
  }
  if (repeatable && "dispatch" in repeatable) {
    // Classify with the dispatcher's own argument reader, so every call form it executes
    // resolves to the same target and input here. The declaration lists only exempt targets,
    // so a selector naming anything else counts as a distinct target: a call whose selectors
    // disagree stays counted, as the dispatcher refuses it as ambiguous.
    const { targets, aliases } = repeatable.dispatch;
    const targetId = (value: string) =>
      Object.hasOwn(targets, value)
        ? value
        : Object.hasOwn(aliases, value)
          ? aliases[value]
          : undefined;
    const call = readDispatchCall(prepareDispatchArguments(args), (value) => [
      targetId(value) ?? `\0other:${value}`,
    ]);
    if ("error" in call) {
      return false;
    }
    const id = targetId(call.id);
    return id !== undefined && isRepeatable(targets[id], call.input);
  }
  const action = readArgument(args, "action");
  return typeof action === "string" && repeatable?.actions.includes(action) === true;
}

/** Record one call in assistant order; returns the note or stop it earns, if any. */
export function observeToolRepeat(
  state: ToolRepeatState,
  toolCall: AgentToolCall,
  tool: AgentTool | undefined,
): ToolRepeatVerdict | undefined {
  if (tool && isRepeatable(tool.repeatable, toolCall.arguments)) {
    resetToolRepeatState(state);
    return undefined;
  }
  // An unknown tool has no argument contract, so churned arguments still repeat the name.
  const key = tool
    ? `${toolCall.name}\0${stableStringify(toolCall.arguments ?? {})}`
    : `${toolCall.name}\0unknown`;
  state.count = state.key === key ? state.count + 1 : 1;
  state.key = key;
  const kind =
    state.count >= TOOL_REPEAT_STOP_AT
      ? "stop"
      : state.count === TOOL_REPEAT_NOTE_AT
        ? "note"
        : undefined;
  return kind
    ? { kind, toolCallId: toolCall.id, toolName: toolCall.name, count: state.count }
    : undefined;
}

function toolLabel(toolName: string): string {
  return /^[A-Za-z0-9_.-]{1,64}$/.test(toolName) ? toolName : "a tool";
}


export function observeSideEffectBudget(
  state: SideEffectBudgetState,
  toolCall: AgentToolCall,
  tool: AgentTool | undefined,
): SideEffectVerdict | undefined {
  if (!tool || (tool.sideEffect !== true && typeof tool.sideEffect !== "number")) {
    return undefined;
  }
  const completed = state.counts.get(toolCall.name) ?? 0;
  const pending = state.pending.get(toolCall.name) ?? 0;
  const budget = typeof tool.sideEffect === "number" ? tool.sideEffect : DEFAULT_SIDE_EFFECT_BUDGET;
  // Admitted-but-unfinished calls occupy capacity: a parallel batch prepares
  // every call before any body completes, so completions alone under-count.
  if (completed + pending < budget) {
    return undefined;
  }
  return { kind: "stop", toolCallId: toolCall.id, toolName: toolCall.name, completedCount: completed };
}

/**
 * Spend one unit of budget when a call to an opted-in tool completes
 * successfully. Success is read from the transport error flag plus the
 * structured result details when present (`ok`/`status`), so a workflow that
 * reports its own failure does not spend the budget and a legitimate retry
 * remains allowed.
 */
export function observeSideEffectCompletion(
  state: SideEffectBudgetState,
  toolName: string,
  tool: AgentTool | undefined,
  result: { details?: unknown },
  isError: boolean,
): void {
  if (!tool || (tool.sideEffect !== true && typeof tool.sideEffect !== "number")) {
    return;
  }
  if (isError || declaresFailure(result)) {
    return;
  }
  state.counts.set(toolName, (state.counts.get(toolName) ?? 0) + 1);
}


function declaresFailure(result: { details?: unknown }): boolean {
  const details = result.details;
  if (typeof details !== "object" || details === null) {
    return false;
  }
  const record = details as Record<string, unknown>;
  if (record.ok === false) {
    return true;
  }
  // Declared process failures are definitive non-deliveries even when the
  // transport flag stayed clean: a non-zero exit or a timeout ran without
  // completing, so the budget must stay free for a legitimate retry.
  if (typeof record.exitCode === "number" && record.exitCode !== 0) {
    return true;
  }
  if (record.timedOut === true || record.cancelled === true) {
    return true;
  }
  // `cancelled` is a definitive terminal failure: the action ran and did not
  // deliver, so it must spend budget considerations as a non-success. Interim
  // checkpoint statuses (needs_approval/needs_input) are neither success nor
  // failure; they do not spend the budget but also never count as delivered.
  const status = typeof record.status === "string" ? record.status : undefined;
  if (status === undefined) {
    return false;
  }
  if (/^(needs_|pending|running)/i.test(status)) {
    // Not a completion: treat as neither success nor failure.
    return true;
  }
  return !/^(ok|complete|success)/i.test(status);
}

/** Model-facing redirect appended to the third identical call's result. */
export function appendToolRepeatNote<T extends AgentToolResult<unknown>>(
  result: T,
  verdict: ToolRepeatVerdict,
): T {
  const text =
    `[System note: You called ${toolLabel(verdict.toolName)} with the same arguments ` +
    `${verdict.count} times in a row. Repeating it is unlikely to help. Change your approach: ` +
    `use different arguments or another tool, ask the user, or answer with what you have. ` +
    `OpenClaw blocks the ${TOOL_REPEAT_STOP_AT}th identical call.]`;
  return copyInternalToolResultState(result, {
    ...result,
    // Match transcript normalization for tools that omit display content.
    content: [...(result.content ?? []), { type: "text", text }],
  });
}

export function createSideEffectBudgetStopResult(verdict: SideEffectVerdict): AgentToolResult<unknown> {
  return {
    content: [
      {
        type: "text",
        text:
          `Not executed: ${toolLabel(verdict.toolName)} already completed successfully ` +
          `${verdict.completedCount} time(s) this run and its side-effect budget is spent. ` +
          `Report the completed result to the user instead of invoking it again.`,
      },
    ],
    details: { status: "blocked", deniedReason: SIDE_EFFECT_BUDGET_CODE, count: verdict.completedCount },
    // No batch-level termination: the refusal is scoped to this tool's result.
    // A terminal turn requires either ALL calls refused (repeat-batch rule) or
    // every batch settling terminate; a budget refusal alongside unrelated tool
    // work must preserve continuation (#204076 revision-5 P2). Asserted false
    // explicitly so the absence of `terminate` is pinned, not implied.
    terminate: false,
  };
}

export function formatSideEffectBudgetStopMessage(verdict: SideEffectVerdict): string {
  return `OpenClaw stopped this turn: ${toolLabel(verdict.toolName)} already completed successfully ${verdict.completedCount} time(s) this run, and further side-effecting invocations are not allowed.`;
}

/** The capped call did not execute; unrelated results can still continue the turn. */
export function createToolRepeatStopResult(verdict: ToolRepeatVerdict): AgentToolResult<unknown> {
  return {
    content: [
      {
        type: "text",
        text: `Not executed: ${toolLabel(verdict.toolName)} was called with the same arguments ${verdict.count} times in a row.`,
      },
    ],
    details: { status: "blocked", deniedReason: TOOL_REPEAT_LIMIT_CODE, count: verdict.count },
    terminate: true,
  };
}

/** User-visible reason for the terminal assistant message. */
export function formatToolRepeatStopMessage(verdict: ToolRepeatVerdict): string {
  return `OpenClaw stopped this turn: the model called ${toolLabel(verdict.toolName)} with the same arguments ${verdict.count} times in a row. Send a new message to continue.`;
}
