import {
  isRuntimeContextMessage,
  type AssistantHistoryMessage,
  type AssistantMessage,
  type Context,
  type Model,
} from "@openclaw/llm-core";
import { stableStringify } from "@openclaw/normalization-core";
import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import type { ResponseInput } from "openai/resources/responses/responses.js";
import {
  buildProviderReplayContext,
  isProviderReplayContext,
  providerReplayContextMatches,
  type ProviderReplayContext,
} from "./provider-replay-context.js";
import { sha256Hex } from "./transport-utils.js";

export type ResponsesInputReplay = { afterResponseId: string; before: string[]; after: string[] };

export function recordResponsesInputReplay(
  message: AssistantMessage,
  replay?: ResponsesInputReplay,
) {
  if (replay) {
    Object.assign(message, { openclawResponsesInputReplay: replay });
  }
}

export function readResponsesInputReplayState(message: AssistantHistoryMessage) {
  const replay =
    "openclawResponsesInputReplay" in message ? message.openclawResponsesInputReplay : undefined;
  return isRecord(replay) ? replay : undefined;
}

function readResponsesInputReplay(
  message: AssistantHistoryMessage,
): ResponsesInputReplay | undefined {
  const replay = readResponsesInputReplayState(message);
  if (
    replay &&
    typeof replay.afterResponseId === "string" &&
    isStringArray(replay.before) &&
    isStringArray(replay.after)
  ) {
    return { afterResponseId: replay.afterResponseId, before: replay.before, after: replay.after };
  }
  return undefined;
}

type ResponsesTimingItem = {
  type: "reasoning_deadline" | "current_time_reminder" | "clock_call" | "clock_call_output";
  id: string;
};

export function isTimingItem(item: unknown): item is ResponsesTimingItem {
  if (!isRecord(item) || typeof item.id !== "string") {
    return false;
  }
  switch (item.type) {
    case "reasoning_deadline":
      return typeof item.deadline === "string" && typeof item.reason === "string";
    case "current_time_reminder":
      return typeof item.current_time === "string";
    case "clock_call":
      return typeof item.call_id === "string";
    case "clock_call_output":
      return typeof item.call_id === "string" && typeof item.output === "string";
    default:
      return false;
  }
}

export function recordResponsesTiming(
  message: AssistantMessage,
  context: ProviderReplayContext,
  output: readonly unknown[],
) {
  const items = output
    .filter((item) => !isRecord(item) || item.type !== "web_search_call")
    .flatMap((item, index) => (isTimingItem(item) ? [{ index, item }] : []));
  if (items.length) {
    Object.assign(message, {
      openclawResponsesInputReplay: {
        ...readResponsesInputReplayState(message),
        timing: { ...context, items },
      },
    });
  }
}

function replayTimingItems(timing: unknown, context: ProviderReplayContext): unknown[] | undefined {
  if (
    !isProviderReplayContext(timing) ||
    !providerReplayContextMatches(timing, context) ||
    timing.model !== context.model ||
    !Array.isArray(timing.items)
  ) {
    return undefined;
  }
  return timing.items;
}

function deadlineOf(items: unknown[]) {
  return items.findLast(
    (entry) =>
      isRecord(entry) && isTimingItem(entry.item) && entry.item.type === "reasoning_deadline",
  );
}

const completedAssistantReplyFingerprints = new WeakMap<ResponseInput, Set<string>>();

export function readCompletedAssistantReplyFingerprints(
  input: unknown,
): ReadonlySet<string> | undefined {
  return Array.isArray(input)
    ? completedAssistantReplyFingerprints.get(input as ResponseInput)
    : undefined;
}

function emitsResponsesReplyItem(message: AssistantHistoryMessage): boolean {
  return message.content.some((block) => block.type === "text" || block.type === "toolCall");
}

function activePersistentRunStart(
  messages: Context["messages"],
  route: ProviderReplayContext,
): number {
  let start = 0;
  let timed = false;
  let completedFixedReply = false;
  for (const [index, message] of messages.entries()) {
    if (isRuntimeContextMessage(message)) {
      continue;
    }
    if (message.role === "user") {
      if (completedFixedReply && !timed) {
        start = index;
      }
      timed = false;
      completedFixedReply = false;
    } else if (message.role === "assistant") {
      const items = replayTimingItems(readResponsesInputReplayState(message)?.timing, route);
      if (items?.some((entry) => isRecord(entry) && isTimingItem(entry.item))) {
        timed = true;
        completedFixedReply = false;
      } else {
        completedFixedReply = message.stopReason === "stop" && emitsResponsesReplyItem(message);
      }
    } else if (message.role === "toolResult") {
      completedFixedReply = false;
    }
  }
  return start;
}

export function restoreCompactedResponsesDeadline(
  context: Context,
  model: Model,
  sessionId: string,
  readHistory: (responseId: string) => readonly AssistantHistoryMessage[] | undefined,
): Context {
  const route = buildProviderReplayContext(model, { sessionId });
  const start = activePersistentRunStart(context.messages, route);
  const firstIndex = context.messages.findIndex(
    (message, index) => index >= start && message.role === "assistant",
  );
  const first = firstIndex >= 0 ? context.messages[firstIndex] : undefined;
  if (!first || first.role !== "assistant" || !first.responseId) {
    return context;
  }
  const replay = readResponsesInputReplayState(first);
  const items = replayTimingItems(replay?.timing, route);
  if (
    !items ||
    deadlineOf(items) ||
    !items.some(
      (entry) =>
        isRecord(entry) && isTimingItem(entry.item) && entry.item.type === "current_time_reminder",
    )
  ) {
    return context;
  }
  const history = readHistory(first.responseId);
  if (!history) {
    return context;
  }
  for (const prior of history) {
    if (
      !prior.responseId ||
      prior.model !== model.id ||
      prior.provider !== model.provider ||
      prior.api !== model.api
    ) {
      break;
    }
    const archived = replayTimingItems(readResponsesInputReplayState(prior)?.timing, route);
    if (!archived) {
      break;
    }
    const deadline = deadlineOf(archived);
    if (!isRecord(deadline)) {
      continue;
    }
    const timing = {
      ...route,
      items: [
        { index: 0, item: deadline.item },
        ...items.flatMap((entry) =>
          isRecord(entry) && typeof entry.index === "number"
            ? [{ index: entry.index + 1, item: entry.item }]
            : [],
        ),
      ],
    };
    const messages = context.messages.slice();
    const restored = { ...first, openclawResponsesInputReplay: { ...replay, timing } };
    messages[firstIndex] = restored;
    return { ...context, messages };
  }
  throw new Error(
    "Persistent lost the response chain. Check completed tool actions before starting another turn.",
  );
}

function restoreTiming(
  input: Array<ResponseInput[number] | ResponsesTimingItem>,
  start: number,
  timing: unknown,
  context: ProviderReplayContext,
) {
  for (const entry of replayTimingItems(timing, context) ?? []) {
    if (
      isRecord(entry) &&
      typeof entry.index === "number" &&
      Number.isSafeInteger(entry.index) &&
      entry.index >= 0 &&
      start + entry.index <= input.length &&
      isTimingItem(entry.item)
    ) {
      input.splice(start + entry.index, 0, { ...entry.item });
    }
  }
}

export function responsesInputFingerprint(item: unknown): string {
  if (
    isRecord(item) &&
    (item.type === "function_call_output" || item.type === "custom_tool_call_output") &&
    typeof item.call_id === "string"
  ) {
    return sha256Hex(stableStringify({ type: item.type, call_id: item.call_id }));
  }
  return sha256Hex(stableStringify(item));
}

export function createResponsesInputReplay(context: ProviderReplayContext) {
  const starts = new Map<string, ResponseInput[number]>();
  const ends = new Map<string, ResponseInput[number]>();
  const fingerprints = new Map<ResponseInput[number], string>();
  const fingerprint = (item: ResponseInput[number]) => {
    const value = fingerprints.get(item) ?? responsesInputFingerprint(item);
    fingerprints.set(item, value);
    return value;
  };
  return (input: ResponseInput, output: ResponseInput, message: AssistantHistoryMessage) => {
    const key = message.turnId || message.responseId;
    const offset = input.length;
    input.push(...output);
    if (message.stopReason === "stop") {
      let completed = completedAssistantReplyFingerprints.get(input);
      for (const item of output) {
        if (("role" in item && item.role === "assistant") || item.type === "function_call") {
          if (!completed) {
            completed = new Set<string>();
            completedAssistantReplyFingerprints.set(input, completed);
          }
          completed.add(fingerprint(item));
        }
      }
    }
    const timing = readResponsesInputReplayState(message)?.timing;
    if (timing) {
      restoreTiming(input, offset, timing, context);
    }
    const start = (key ? starts.get(key) : undefined) ?? input[offset];
    if (key && start) {
      starts.set(key, start);
    }
    let end = input.at(-1);
    const replay = readResponsesInputReplay(message);
    const parent = replay ? ends.get(replay.afterResponseId) : undefined;
    if (
      replay &&
      parent &&
      message.provider === context.provider &&
      message.api === context.api &&
      message.model === context.model
    ) {
      const take = (keys: string[]) => {
        const moved: ResponseInput = [];
        for (const inputKey of keys.toReversed()) {
          const boundary = input.indexOf(parent);
          const index = input.findLastIndex(
            (item, position) => position > boundary && fingerprint(item) === inputKey,
          );
          if (index > boundary) {
            moved.unshift(...input.splice(index, 1));
          }
        }
        return moved;
      };
      const before = take(replay.before);
      const after = take(replay.after);
      input.splice(start ? input.indexOf(start) : input.length, 0, ...before);
      end = input.at(-1);
      input.push(...after);
    }
    if (message.responseId && end) {
      ends.set(message.responseId, end);
    }
  };
}
