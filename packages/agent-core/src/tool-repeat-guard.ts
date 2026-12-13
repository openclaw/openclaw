import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { prepareDispatchArguments, readDispatchCall } from "./dispatch-call.js";
import { copyInternalToolResultState } from "./internal-hooks.js";
import type { AgentTool, AgentToolCall, AgentToolResult, ToolRepeatable } from "./types.js";

export const TOOL_REPEAT_LIMIT_CODE = "tool_repeat_limit";
export const TOOL_REPEAT_NOTE_AT = 3;
export const TOOL_REPEAT_STOP_AT = 20;

/** @internal Streak for one accepted user input, kept across Agent.continue() retries. */
export type ToolRepeatState = { key?: string; count: number };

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
): ToolRepeatVerdict | undefined {
  if (tool && isRepeatable(tool.repeatable, toolCall.arguments)) {
    resetToolRepeatState(state);
    return undefined;
  }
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

export function formatToolRepeatStopMessage(verdict: ToolRepeatVerdict): string {
  return `OpenClaw stopped this turn: the model called ${toolLabel(verdict.toolName)} with the same arguments ${verdict.count} times in a row. Send a new message to continue.`;
}
