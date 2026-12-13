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
import { supportsNativeOpenAIResponsesEndpoint } from "./openai-responses-endpoint.js";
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

export type CompletedReplyRequirement = {
  fingerprint: string;
  minCount: number;
};

export type CompactionWaiverSpec = {
  boundaryUserOrdinal: number;
  requirements: CompletedReplyRequirement[];
  ineligibleTurnReplyCounts: ReadonlyMap<string, number>;
};

const compactedDeadlineWaivedBoundaryOrdinal = new WeakMap<Context, number>();
const completedReplyRequirementsByInput = new WeakMap<ResponseInput, CompactionWaiverSpec>();

export function getCompactedDeadlineWaiverBoundaryOrdinal(context: Context): number | undefined {
  return compactedDeadlineWaivedBoundaryOrdinal.get(context);
}

export function isCompactedDeadlineWaived(context: Context): boolean {
  return compactedDeadlineWaivedBoundaryOrdinal.has(context);
}

export function createWaivedReplyTracker(
  route: ProviderReplayContext,
  boundaryUserOrdinal: number,
) {
  const ineligibleReplyCounts = new Map<string, number>();
  const eligibleReplyFingerprints = new Set<string>();
  const targetTurnOrdinal = boundaryUserOrdinal - 1;
  let currentUserOrdinal = -1;
  return {
    onUserMessage() {
      currentUserOrdinal += 1;
    },
    record(output: readonly ResponseInput[number][], message: AssistantHistoryMessage) {
      if (currentUserOrdinal !== targetTurnOrdinal) {
        return;
      }
      const timing = readResponsesInputReplayState(message)?.timing;
      const hasTiming = Boolean(
        replayTimingItems(timing, route)?.some(
          (entry) => isRecord(entry) && isTimingItem(entry.item),
        ),
      );
      const isEligibleCompletedReply = isCompletedFixedReply(message) && !hasTiming;
      for (const item of output) {
        if (
          ("role" in item &&
            item.role === "assistant" &&
            (!("phase" in item) || item.phase !== "commentary")) ||
          item.type === "function_call"
        ) {
          const canonical = canonicalResponsesInputFingerprint(item);
          if (isEligibleCompletedReply) {
            eligibleReplyFingerprints.add(canonical);
          } else {
            ineligibleReplyCounts.set(canonical, (ineligibleReplyCounts.get(canonical) ?? 0) + 1);
          }
        }
      }
    },
    finalize(input: ResponseInput) {
      if (eligibleReplyFingerprints.size > 0) {
        completedReplyRequirementsByInput.set(input, {
          boundaryUserOrdinal,
          requirements: Array.from(eligibleReplyFingerprints, (fp) => ({
            fingerprint: fp,
            minCount: (ineligibleReplyCounts.get(fp) ?? 0) + 1,
          })),
          ineligibleTurnReplyCounts: new Map(ineligibleReplyCounts),
        });
      }
    },
  };
}

export function readCompletedReplyRequirements(input: unknown): CompactionWaiverSpec | undefined {
  return Array.isArray(input)
    ? completedReplyRequirementsByInput.get(input as ResponseInput)
    : undefined;
}

function normalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => (entry === undefined ? null : normalizeJsonValue(entry)));
  }
  if (isRecord(value)) {
    const normalized: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) {
        normalized[key] = normalizeJsonValue(entry);
      }
    }
    return normalized;
  }
  return value;
}

export function canonicalResponsesInputFingerprint(item: unknown): string {
  return responsesInputFingerprint(normalizeJsonValue(item));
}

function emitsResponsesReplyItem(message: AssistantHistoryMessage): boolean {
  return message.content.some((block) => block.type === "text" || block.type === "toolCall");
}

export function isWireInstructionUserMessage(
  message: Context["messages"][number],
  model: Model,
): boolean {
  if (isRuntimeContextMessage(message)) {
    return true;
  }
  return Boolean(
    message.role === "user" &&
    message.operatorMessage &&
    supportsNativeOpenAIResponsesEndpoint(model) &&
    (typeof message.content === "string" ||
      message.content.every((block) => block.type === "text")),
  );
}

function isCompletedFixedReply(message: AssistantHistoryMessage): boolean {
  if (message.stopReason !== "stop") {
    return false;
  }
  if ("endTurn" in message && message.endTurn === false) {
    return false;
  }
  return emitsResponsesReplyItem(message);
}

function activePersistentRunStart(
  messages: Context["messages"],
  model: Model,
  route: ProviderReplayContext,
): { start: number; boundaryUserOrdinal: number } {
  let start = 0;
  let boundaryUserOrdinal = -1;
  let userOrdinal = 0;
  let timed = false;
  let completedFixedReply = false;
  for (const [index, message] of messages.entries()) {
    if (isWireInstructionUserMessage(message, model)) {
      continue;
    }
    if (message.role === "user") {
      if (completedFixedReply && !timed) {
        start = index;
        boundaryUserOrdinal = userOrdinal;
      }
      userOrdinal += 1;
      timed = false;
      completedFixedReply = false;
    } else if (message.role === "assistant") {
      const items = replayTimingItems(readResponsesInputReplayState(message)?.timing, route);
      if (items?.some((entry) => isRecord(entry) && isTimingItem(entry.item))) {
        timed = true;
        completedFixedReply = false;
      } else {
        completedFixedReply = isCompletedFixedReply(message);
      }
    } else if (message.role === "toolResult") {
      completedFixedReply = false;
    }
  }
  return { start, boundaryUserOrdinal };
}

function hasUnrecoverableCompactedReminder(
  messages: Context["messages"],
  model: Model,
  route: ProviderReplayContext,
  readHistory: (responseId: string) => readonly AssistantHistoryMessage[] | undefined,
): boolean {
  const first = messages.find((message) => message.role === "assistant");
  if (!first?.responseId) {
    return false;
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
    return false;
  }
  const history = readHistory(first.responseId);
  if (!history) {
    return false;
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
    if (isRecord(deadlineOf(archived))) {
      return false;
    }
  }
  return true;
}

export function restoreCompactedResponsesDeadline(
  context: Context,
  model: Model,
  sessionId: string,
  readHistory: (responseId: string) => readonly AssistantHistoryMessage[] | undefined,
): Context {
  const route = buildProviderReplayContext(model, { sessionId });
  const { start, boundaryUserOrdinal } = activePersistentRunStart(context.messages, model, route);
  const waivedPrior =
    start > 0 &&
    boundaryUserOrdinal > 0 &&
    hasUnrecoverableCompactedReminder(context.messages.slice(0, start), model, route, readHistory);
  const markWaived = (next: Context): Context => {
    if (!waivedPrior) {
      return next;
    }
    const marked = next === context ? { ...context } : next;
    compactedDeadlineWaivedBoundaryOrdinal.set(marked, boundaryUserOrdinal);
    return marked;
  };
  const firstIndex = context.messages.findIndex(
    (message, index) => index >= start && message.role === "assistant",
  );
  const first = firstIndex >= 0 ? context.messages[firstIndex] : undefined;
  if (!first || first.role !== "assistant" || !first.responseId) {
    return markWaived(context);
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
    return markWaived(context);
  }
  const history = readHistory(first.responseId);
  if (!history) {
    return markWaived(context);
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
    return markWaived({ ...context, messages });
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
