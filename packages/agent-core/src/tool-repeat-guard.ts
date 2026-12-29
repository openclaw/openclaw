import type { AssistantMessage } from "@openclaw/llm-core";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { prepareDispatchArguments, readDispatchCall } from "./dispatch-call.js";
import { uuidv7 } from "./harness/session/uuid.js";
import {
  copyInternalToolResultState,
  getInternalToolRepeatArguments,
  hasEffectiveBeforeToolCall,
} from "./internal-hooks.js";
import {
  currentTurnInstructionText,
  SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE,
} from "./operator-messages.js";
import type {
  AgentContext,
  AgentLoopConfig,
  AgentMessage,
  AgentTool,
  AgentToolCall,
  AgentToolResult,
  CustomMessage,
  ToolRepeatable,
} from "./types.js";

export const TOOL_REPEAT_LIMIT_CODE = "tool_repeat_limit";
export const TOOL_REPEAT_NOTE_AT = 3;
export const TOOL_REPEAT_STOP_AT = 20;

/** @internal Streak for one accepted user input, kept across Agent.continue() retries. */
export type ToolRepeatState = {
  key?: string;
  count: number;
  exactKey?: string;
  exactCount: number;
  recovery?: {
    attempts: number;
    blocked: Map<string, ToolRepeatVerdict>;
    limit: number;
    pendingGuidance?: CustomMessage;
  };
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
  state.recovery = undefined;
  resetStreak(state);
}

function resetStreak(state: ToolRepeatState): void {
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

function exactRepeatKey(call: AgentToolCall): string {
  return `${call.name}\0${stableStringify(call.arguments ?? {})}`;
}

export function mayBlockNextToolCall(state: ToolRepeatState | undefined): boolean {
  return (
    state !== undefined &&
    (Boolean(state.recovery?.blocked.size) ||
      Math.max(state.count, state.exactCount) + 1 >= TOOL_REPEAT_STOP_AT)
  );
}

export function mayBlockPendingToolCalls(
  config: Pick<AgentLoopConfig, "toolRepeatState" | "beforeToolCall" | "resolveDeferredTool">,
  tools: AgentContext["tools"],
  content: AssistantMessage["content"],
  start: number,
  unfinished?: ReadonlySet<number>,
): boolean {
  const state = config.toolRepeatState;
  if (
    !state ||
    (!state.recovery &&
      Math.max(state.count, state.exactCount) + content.length - start < TOOL_REPEAT_STOP_AT)
  ) {
    return false;
  }
  if (unfinished?.size) {
    let name: string | undefined;
    let count = 0;
    let uncertain = false;
    for (let i = start; i < content.length; i++) {
      const call = content[i];
      if (call?.type !== "toolCall") {
        continue;
      }
      if (name !== call.name) {
        count =
          name === undefined && state.key?.startsWith(call.name + "\0")
            ? Math.max(state.count, state.exactCount)
            : 0;
        name = call.name;
        uncertain = false;
      }
      if (unfinished.has(i)) {
        uncertain = true;
        for (const blocked of state.recovery?.blocked.values() ?? []) {
          if (blocked.toolName === name) {
            return true;
          }
        }
      }
      if (++count >= TOOL_REPEAT_STOP_AT && uncertain) {
        return true;
      }
    }
  }
  const preview = { ...state };
  let deferredName: string | undefined;
  let deferredCount = 0;
  for (let index = start; index < content.length; index++) {
    const block = content[index];
    if (block?.type !== "toolCall") {
      continue;
    }
    const tool = tools?.find((candidate) => candidate.name === block.name);
    if (!tool && config.resolveDeferredTool) {
      const exact = exactRepeatKey(block);
      const unresolved = block.name + "\0unknown";
      const projected = block.name + "\0projected:";
      if (deferredName !== block.name) {
        deferredName = block.name;
        deferredCount =
          preview.key === unresolved || preview.key?.startsWith(projected) ? preview.count : 0;
        for (const key of state.recovery?.blocked.keys() ?? []) {
          if (key === unresolved || key.startsWith(projected)) {
            return true;
          }
        }
      }
      if (++deferredCount >= TOOL_REPEAT_STOP_AT) {
        return true;
      }
      if (observeRepeatKeys(preview, block, exact, exact)?.kind === "stop") {
        return true;
      }
      continue;
    }
    deferredName = undefined;
    if (
      observeToolRepeat(preview, block, tool, !hasEffectiveBeforeToolCall(config.beforeToolCall))
        ?.kind === "stop"
    ) {
      return true;
    }
  }
  return false;
}

export function observeToolRepeat(
  state: ToolRepeatState,
  toolCall: AgentToolCall,
  tool: AgentTool | undefined,
  allowArgumentProjection = true,
): ToolRepeatVerdict | undefined {
  if (tool && isRepeatable(tool.repeatable, toolCall.arguments)) {
    resetStreak(state);
    return undefined;
  }
  const key = tool ? exactRepeatKey(toolCall) : `${toolCall.name}\0unknown`;
  const projected =
    tool && allowArgumentProjection
      ? getInternalToolRepeatArguments(tool)?.(toolCall.arguments)
      : undefined;
  const comparisonKey =
    projected !== undefined && projected !== toolCall.arguments
      ? `${toolCall.name}\0projected:${stableStringify(projected)}`
      : key;
  return observeRepeatKeys(state, toolCall, key, comparisonKey);
}

function observeRepeatKeys(
  state: ToolRepeatState,
  toolCall: AgentToolCall,
  key: string,
  comparisonKey: string,
): ToolRepeatVerdict | undefined {
  // Exact repeats count across eligibility changes. Only consecutive eligible calls
  // count toward a projected stop: never seed a new projection with the exact streak.
  state.exactCount = state.exactKey === key ? state.exactCount + 1 : 1;
  state.exactKey = key;
  state.count = state.key === comparisonKey ? state.count + 1 : 1;
  state.key = comparisonKey;
  const count = Math.max(state.count, state.exactCount);
  if (state.recovery && count < TOOL_REPEAT_STOP_AT) {
    const blocked = state.recovery.blocked.get(comparisonKey) ?? state.recovery.blocked.get(key);
    if (blocked) {
      return { ...blocked, toolCallId: toolCall.id };
    }
  }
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

export function toolRepeatGuidanceId(message: AgentMessage): string | undefined {
  if (
    message.role !== "custom" ||
    message.customType !== SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE ||
    message.display ||
    message.excludeFromContext
  ) {
    return undefined;
  }
  const id = readArgument(message.details, "toolRepeatGuidanceId");
  return typeof id === "string" &&
    id &&
    readArgument(message.details, "kind") === "runtime-context" &&
    readArgument(message.details, "turnScoped") === true
    ? id
    : undefined;
}

export function createToolRepeatRecoveryGuidance(attempt: number): CustomMessage {
  return {
    role: "custom",
    customType: SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE,
    display: false,
    details: {
      kind: "runtime-context",
      turnScoped: true,
      replay: "append",
      toolRepeatGuidanceId: uuidv7(),
    },
    content: currentTurnInstructionText(
      attempt === 1
        ? "The repeated call stays blocked. Check what already completed. Use a different approach or answer with what you have."
        : "Finish now without calling tools. Answer from the results you have or explain what is missing.",
    ),
    timestamp: Date.now(),
  };
}

export function createToolRepeatStopResult(
  verdict: ToolRepeatVerdict,
  recovery: ToolRepeatState["recovery"],
): AgentToolResult<unknown> {
  return {
    content: [
      {
        type: "text",
        text: `Not executed: ${toolLabel(verdict.toolName)} was called with the same arguments ${verdict.count} times in a row.`,
      },
    ],
    details: { status: "blocked", deniedReason: TOOL_REPEAT_LIMIT_CODE, count: verdict.count },
    ...(recovery ? {} : { terminate: true }),
  };
}

export function formatToolRepeatStopMessage(verdict: ToolRepeatVerdict): string {
  return `OpenClaw stopped this turn: the model called ${toolLabel(verdict.toolName)} with the same arguments ${verdict.count} times in a row. Send a new message to continue.`;
}
