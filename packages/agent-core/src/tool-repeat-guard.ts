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
import { copyInternalToolResultState, getInternalToolRepeatArguments } from "./internal-hooks.js";
import type { AgentTool, AgentToolCall, AgentToolResult, ToolRepeatable } from "./types.js";

export const TOOL_REPEAT_LIMIT_CODE = "tool_repeat_limit";
export const TOOL_REPEAT_NOTE_AT = 3;
export const TOOL_REPEAT_STOP_AT = 20;

/** @internal Streak for one accepted user input, kept across Agent.continue() retries. */
export type ToolRepeatState = {
  key?: string;
  count: number;
  exactKey?: string;
  exactCount: number;
};

export type ToolRepeatVerdict = {
  kind: "note" | "stop";
  toolCallId: string;
  toolName: string;
  count: number;
};

export function createToolRepeatState(): ToolRepeatState {
  return { count: 0, exactCount: 0 };
}

export function resetToolRepeatState(state: ToolRepeatState): void {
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
  allowArgumentProjection = true,
): ToolRepeatVerdict | undefined {
  if (tool && isRepeatable(tool.repeatable, toolCall.arguments)) {
    resetToolRepeatState(state);
    return undefined;
  }
  // An unknown tool has no argument contract, so churned arguments still repeat the name.
  const exactKey = tool
    ? `${toolCall.name}\0${stableStringify(toolCall.arguments ?? {})}`
    : `${toolCall.name}\0unknown`;
  const projected =
    tool && allowArgumentProjection
      ? getInternalToolRepeatArguments(tool)?.(toolCall.arguments)
      : undefined;
  const key =
    projected !== undefined && projected !== toolCall.arguments
      ? `${toolCall.name}\0projected:${stableStringify(projected)}`
      : exactKey;
  // Policy or catalog changes may disable the projection. Carry only the trailing
  // identical raw calls across that boundary, not calls that merely shared a projection.
  state.exactCount = state.exactKey === exactKey ? state.exactCount + 1 : 1;
  state.exactKey = exactKey;
  state.count = state.key === key ? state.count + 1 : state.exactCount;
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
