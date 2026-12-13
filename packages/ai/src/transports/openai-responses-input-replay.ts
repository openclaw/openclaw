import type { AssistantHistoryMessage, AssistantMessage, Model, Context } from "@openclaw/llm-core";
import { stableStringify } from "@openclaw/normalization-core";
import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import type { ResponseInput } from "openai/resources/responses/responses.js";
import { projectJsonObject, projectedJsonEqual } from "./openai-responses-json-projection.js";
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

export type CompactedDeadlineEvidence = {
  timingIds: Set<string>;
  dialogue: Array<{ key: string; completed: boolean }>;
};

export function restoreCompactedResponsesDeadline(
  context: Context,
  model: Model,
  sessionId: string,
  readHistory: (responseId: string) => readonly AssistantHistoryMessage[] | undefined,
  discardsTiming?: (evidence: CompactedDeadlineEvidence) => boolean,
): Context {
  const first = context.messages.find((message) => message.role === "assistant");
  if (!first?.responseId) {
    return context;
  }
  const route = buildProviderReplayContext(model, { sessionId });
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
    messages[messages.indexOf(first)] = restored;
    return { ...context, messages };
  }
  if (
    discardsTiming?.({
      timingIds: new Set(
        items.flatMap((entry) =>
          isRecord(entry) && isTimingItem(entry.item) ? [entry.item.id] : [],
        ),
      ),
      dialogue: [],
    })
  ) {
    return context;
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

function messageFingerprint(item: Record<string, unknown>, includeText: boolean): string {
  const message =
    !includeText && Array.isArray(item.content)
      ? {
          ...item,
          content: item.content.map((part: unknown) =>
            isRecord(part) &&
            part.type === (item.role === "user" ? "input_text" : "output_text") &&
            typeof part.text === "string"
              ? { ...part, text: "" }
              : part,
          ),
        }
      : !includeText && typeof item.content === "string"
        ? { ...item, content: "" }
        : item;
  return responsesInputFingerprint(projectJsonObject(message));
}

function dialogueKey(item: unknown, includeText = true): string | undefined {
  if (!isRecord(item)) {
    return undefined;
  }
  if (item.role === "user") {
    return "user";
  }
  return item.role === "assistant" ? messageFingerprint(item, includeText) : undefined;
}

export function preserveCompactedWireTransition(request: unknown): (payload: unknown) => unknown {
  const controls = (payload: unknown) => {
    if (!isRecord(payload) || !Array.isArray(payload.input)) {
      return undefined;
    }
    const input: unknown[] = [];
    const dialogue: string[] = [];
    for (const item of payload.input) {
      if (!isRecord(item)) {
        return undefined;
      }
      if (item.type === "configuration_update" || isTimingItem(item)) {
        input.push(projectJsonObject(item));
      } else if (item.role === "system" || item.role === "developer") {
        continue;
      } else if (item.role === "assistant" || item.role === "user") {
        dialogue.push(messageFingerprint(item, true));
        input.push(messageFingerprint(item, false));
      } else {
        input.push([item.role ?? item.type, item.call_id ?? null]);
      }
    }
    return {
      transition: [
        payload.previous_response_id ?? null,
        projectJsonObject({ reasoning: payload.reasoning }),
        input,
      ],
      dialogue,
    };
  };
  const admitted = controls(request);
  return (payload) => {
    const candidate = controls(payload);
    const origins = new Map(admitted?.dialogue.map((key) => [key, key]));
    if (
      !admitted ||
      !candidate ||
      !projectedJsonEqual(admitted.transition, candidate.transition) ||
      candidate.dialogue.some((key, index) => {
        const original = admitted.dialogue[index];
        if (original === undefined || (origins.has(key) && origins.get(key) !== original)) {
          return true;
        }
        origins.set(key, original);
        return false;
      })
    ) {
      throw new Error(
        "Persistent lost the response chain. Check completed tool actions before starting another turn.",
      );
    }
    return payload;
  };
}

export function matchCompletedReplies(
  input: readonly unknown[],
  dialogue: CompactedDeadlineEvidence["dialogue"],
): ReadonlySet<number> {
  const matched = new Set<number>();
  const actual: Array<{ key: string; shape?: string; index: number }> = [];
  const matches = (source: (typeof dialogue)[number] | undefined, item: (typeof actual)[number]) =>
    source && source.key === (source.completed ? item.key : item.shape);
  const first: number[] = [];
  for (const [index, item] of input.entries()) {
    const key = dialogueKey(item);
    if (key !== undefined) {
      const entry = { key, shape: dialogueKey(item, false), index };
      if (matches(dialogue[first.length], entry)) {
        first.push(actual.length);
      }
      actual.push(entry);
    }
  }
  if (first.length === dialogue.length) {
    let expected = dialogue.length - 1;
    for (let i = actual.length - 1; expected >= 0 && i >= 0; --i) {
      const item = actual[i];
      const source = dialogue[expected];
      if (item && source && matches(source, item)) {
        if (source.completed && first[expected] === i) {
          matched.add(item.index);
        }
        expected--;
      }
    }
  }
  return matched;
}

export function recordCompactedDeadlineEvidence(
  evidence: CompactedDeadlineEvidence,
  input: ResponseInput,
  completed: ReadonlySet<ResponseInput[number]>,
) {
  evidence.dialogue.length = 0;
  let unanchored = true;
  const lastUser = input.findLastIndex((item) => "role" in item && item.role === "user");
  for (const [index, item] of input.entries()) {
    const timing: unknown = item;
    if (unanchored && isTimingItem(timing)) {
      if (timing.type === "reasoning_deadline") {
        unanchored = false;
      } else {
        evidence.timingIds.add(timing.id);
      }
    }
    if (index <= lastUser) {
      const done = completed.has(item);
      const key = dialogueKey(item, done);
      if (key !== undefined) {
        evidence.dialogue.push({ key, completed: done });
      }
    }
  }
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
