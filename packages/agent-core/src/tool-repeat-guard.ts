import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { prepareDispatchArguments, readDispatchCall } from "./dispatch-call.js";
import { copyInternalToolResultState, getInternalToolRepeatArguments } from "./internal-hooks.js";
import type { AgentTool, AgentToolCall, AgentToolResult, ToolRepeatable } from "./types.js";

export const TOOL_REPEAT_LIMIT_CODE = "tool_repeat_limit";
export const TOOL_REPEAT_NOTE_AT = 3;
export const TOOL_REPEAT_STOP_AT = 20;

export type ToolRepeatRecoveryBudget = { recoveriesUsed: number };

/** @internal Streak for one accepted user input, kept across Agent.continue() retries. */
export type ToolRepeatState = {
  key?: string;
  count: number;
  exactKey?: string;
  exactCount: number;
  recovery: ToolRepeatRecoveryBudget;
};

export type ToolRepeatVerdict = {
  kind: "note" | "stop";
  toolCallId: string;
  toolName: string;
  count: number;
};

export function createToolRepeatState(): ToolRepeatState {
  return { count: 0, exactCount: 0, recovery: { recoveriesUsed: 0 } };
}

export function resetToolRepeatState(state: ToolRepeatState): void {
  resetToolRepeatStreak(state);
  state.recovery.recoveriesUsed = 0;
}

function resetToolRepeatStreak(state: ToolRepeatState): void {
  state.key = undefined;
  state.count = 0;
  state.exactKey = undefined;
  state.exactCount = 0;
}

function readArgument(args: unknown, name: string): unknown {
  return typeof args === "object" && args !== null ? Reflect.get(args, name) : undefined;
}

function isRepeatable(repeatable: ToolRepeatable | undefined, args: unknown): boolean {
  if (repeatable === true) {
    return true;
  }
  if (repeatable && "dispatch" in repeatable) {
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

export function observeToolRepeat(
  state: ToolRepeatState,
  toolCall: AgentToolCall,
  tool: AgentTool | undefined,
  allowArgumentProjection = true,
): ToolRepeatVerdict | undefined {
  if (tool && isRepeatable(tool.repeatable, toolCall.arguments)) {
    resetToolRepeatStreak(state);
    return undefined;
  }
  const key = tool
    ? `${toolCall.name}\0${stableStringify(toolCall.arguments ?? {})}`
    : `${toolCall.name}\0unknown`;
  const projected =
    tool && allowArgumentProjection
      ? getInternalToolRepeatArguments(tool)?.(toolCall.arguments)
      : undefined;
  const comparisonKey =
    projected !== undefined && projected !== toolCall.arguments
      ? `${toolCall.name}\0projected:${stableStringify(projected)}`
      : key;
  // Exact repeats count across eligibility changes. Only consecutive eligible calls
  // count toward a projected stop: never seed a new projection with the exact streak.
  state.exactCount = state.exactKey === key ? state.exactCount + 1 : 1;
  state.exactKey = key;
  state.count = state.key === comparisonKey ? state.count + 1 : 1;
  state.key = comparisonKey;
  const count = Math.max(state.count, state.exactCount);
  const kind =
    count >= TOOL_REPEAT_STOP_AT ? "stop" : count === TOOL_REPEAT_NOTE_AT ? "note" : undefined;
  return kind ? { kind, toolCallId: toolCall.id, toolName: toolCall.name, count } : undefined;
}

function toolLabel(toolName: string): string {
  return /^[A-Za-z0-9_.-]{1,64}$/.test(toolName) ? toolName : "a tool";
}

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
    content: [...(result.content ?? []), { type: "text", text }],
  });
}

export function createToolRepeatStopResult(
  verdict: ToolRepeatVerdict,
  recovering = false,
): AgentToolResult<unknown> {
  const blocked = `Not executed: ${toolLabel(verdict.toolName)} was called with the same arguments ${verdict.count} times in a row.`;
  return {
    content: [
      {
        type: "text",
        text: recovering
          ? `${blocked} This call stays blocked. Answer from the results you already have, or say what is missing.`
          : blocked,
      },
    ],
    details: { status: "blocked", deniedReason: TOOL_REPEAT_LIMIT_CODE, count: verdict.count },
    ...(recovering ? {} : { terminate: true }),
  };
}

export function formatToolRepeatStopMessage(verdict: ToolRepeatVerdict): string {
  return `OpenClaw stopped this turn: the model called ${toolLabel(verdict.toolName)} with the same arguments ${verdict.count} times in a row. Send a new message to continue.`;
}
