import type { AssistantHistoryMessage, AssistantMessage, Model } from "@openclaw/llm-core";
import { stableStringify } from "@openclaw/normalization-core";
import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import type { ResponseInput } from "openai/resources/responses/responses.js";
import type { OpenAIResponsesOptions } from "./openai-responses-contracts.js";
import { ResponsesPersistentChainError } from "./openai-responses-stream-errors.js";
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

type TimingItem = {
  type: "reasoning_deadline" | "current_time_reminder" | "clock_call" | "clock_call_output";
  id: string;
};

export function isTimingItem(item: unknown): item is TimingItem {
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

export function recordResponsesTiming(message: AssistantMessage, output: readonly unknown[]) {
  const timing = output.flatMap((item, index) => (isTimingItem(item) ? [{ index, item }] : []));
  if (timing.length) {
    Object.assign(message, {
      openclawResponsesInputReplay: { ...readResponsesInputReplayState(message), timing },
    });
  }
}

function findCompactedDeadline(history: readonly AssistantHistoryMessage[], model: Model) {
  for (const message of history) {
    if (
      message.provider !== model.provider ||
      message.model !== model.id ||
      message.api !== model.api ||
      message.stopReason !== "toolUse" ||
      !message.responseId
    ) {
      break;
    }
    const timing = readResponsesInputReplayState(message)?.timing;
    if (!Array.isArray(timing)) {
      break;
    }
    for (const entry of timing.toReversed()) {
      if (isRecord(entry) && isTimingItem(entry.item) && entry.item.type === "reasoning_deadline") {
        return entry.item;
      }
    }
  }
  return undefined;
}

function appendTimedOutput(
  input: Array<ResponseInput[number] | TimingItem>,
  output: ResponseInput,
  timing: unknown[],
) {
  const start = input.length;
  input.push(...output);
  for (const entry of timing) {
    if (
      isRecord(entry) &&
      typeof entry.index === "number" &&
      Number.isSafeInteger(entry.index) &&
      entry.index >= 0 &&
      start + entry.index <= input.length &&
      isTimingItem(entry.item)
    ) {
      input.splice(start + entry.index, 0, entry.item);
    }
  }
}

export function responsesInputFingerprint(item: unknown): string {
  // The call owns result placement even when payload hooks rewrite its body.
  // Matching result text would lose deferred ordering on saved-history replay.
  if (
    isRecord(item) &&
    (item.type === "function_call_output" || item.type === "custom_tool_call_output") &&
    typeof item.call_id === "string"
  ) {
    return sha256Hex(stableStringify({ type: item.type, call_id: item.call_id }));
  }
  return sha256Hex(stableStringify(item));
}

/** Reconstruct delivery order without rewriting durable local completion events. */
export function createResponsesInputReplay(
  model: Model,
  replayTiming: boolean | OpenAIResponsesOptions["readCompactedToolHistory"] = false,
) {
  let firstAssistant = true;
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
    const start = (key ? starts.get(key) : undefined) ?? output[0];
    if (key && start) {
      starts.set(key, start);
    }
    const sameRoute =
      message.provider === model.provider &&
      message.api === model.api &&
      message.model === model.id;
    const timing =
      replayTiming && sameRoute ? readResponsesInputReplayState(message)?.timing : undefined;
    if (
      firstAssistant &&
      typeof replayTiming === "function" &&
      message.responseId &&
      Array.isArray(timing) &&
      timing.some(
        (entry) =>
          isRecord(entry) &&
          isTimingItem(entry.item) &&
          entry.item.type === "current_time_reminder",
      ) &&
      !timing.some(
        (entry) =>
          isRecord(entry) && isTimingItem(entry.item) && entry.item.type === "reasoning_deadline",
      )
    ) {
      const prior = replayTiming(message.responseId);
      if (prior) {
        const deadline = findCompactedDeadline(prior, model);
        if (!deadline) {
          throw new ResponsesPersistentChainError();
        }
        appendTimedOutput(input, [], [{ index: 0, item: deadline }]);
      }
    }
    firstAssistant = false;
    if (Array.isArray(timing)) {
      appendTimedOutput(input, output, timing);
    } else {
      input.push(...output);
    }
    let end = input.at(-1);
    const replay = readResponsesInputReplay(message);
    const parent = replay ? ends.get(replay.afterResponseId) : undefined;
    if (replay && parent && sameRoute) {
      const take = (keys: string[]) => {
        const moved: ResponseInput = [];
        // Match the most recent occurrence within this parent's suffix. Identical
        // older user inputs must not be moved when history was edited or compacted.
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
      // Deferred inputs are not part of this response's prefix.
      ends.set(message.responseId, end);
    }
  };
}
