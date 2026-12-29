import {
  isRuntimeContextMessage,
  type AssistantHistoryMessage,
  type AssistantMessage,
  type Context,
  type Model,
  type ToolResultMessage,
} from "@openclaw/llm-core";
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

export function persistentChainLostError() {
  return Object.assign(
    new Error(
      "Persistent lost the response chain. Check completed tool actions before starting another turn.",
    ),
    { code: "persistent_chain_lost" },
  );
}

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

const timingFields = {
  reasoning_deadline: ["deadline", "reason"],
  current_time_reminder: ["current_time"],
  clock_call: ["call_id"],
  clock_call_output: ["call_id", "output"],
} as const;

type ResponsesTimingItem = { type: keyof typeof timingFields; id: string };

function hasTimingType(
  item: Record<string, unknown>,
): item is Record<string, unknown> & { type: ResponsesTimingItem["type"] } {
  return typeof item.type === "string" && Object.hasOwn(timingFields, item.type);
}

export function isTimingItem(item: unknown): item is ResponsesTimingItem {
  return (
    isRecord(item) &&
    typeof item.id === "string" &&
    hasTimingType(item) &&
    timingFields[item.type].every((key) => typeof item[key] === "string")
  );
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

type DialogueIdentity = {
  readonly user: boolean;
  readonly key: string;
  readonly shape: string;
  readonly completed?: string;
};

export type CompactedDeadlineEvidence = {
  readonly timingIds: ReadonlySet<string>;
  readonly dialogue: readonly DialogueIdentity[];
  readonly activation?: number;
};

export function isEmptyFailedReply(message: {
  role: string;
  stopReason?: unknown;
  content?: unknown;
}) {
  return (
    message.role === "assistant" &&
    message.stopReason === "error" &&
    Array.isArray(message.content) &&
    message.content.length === 0
  );
}

function awaitsReplyToUser(
  messages: Context["messages"],
  isPlaceholderResult: CompactedTranscript["isPlaceholderResult"],
) {
  const unanswered = new Set<string>();
  for (const message of messages) {
    if (message.role === "toolResult") {
      if (!isPlaceholderResult(message)) {
        unanswered.delete(message.toolCallId);
      }
    } else if (
      message.role === "assistant" &&
      message.stopReason !== "error" &&
      message.stopReason !== "aborted"
    ) {
      for (const block of message.content) {
        if (block.type === "toolCall") {
          unanswered.add(block.id);
        }
      }
    }
  }
  const last = messages.findLast(
    (message) =>
      !isRuntimeContextMessage(message) &&
      !(message.role === "user" && message.operatorMessage) &&
      !isEmptyFailedReply(message),
  );
  return unanswered.size === 0 && last?.role === "user";
}

export type CompactedTranscript = {
  readonly readHistory: (responseId: string) => readonly AssistantHistoryMessage[] | undefined;
  readonly isPlaceholderResult: (message: ToolResultMessage) => boolean;
  readonly isArtifactReply: (message: AssistantHistoryMessage) => boolean;
};

function repliedOnRoute(
  message: AssistantHistoryMessage,
  model: Model,
  route: ProviderReplayContext,
) {
  const timing = readResponsesInputReplayState(message)?.timing;
  return (
    message.model === model.id &&
    message.provider === model.provider &&
    message.api === model.api &&
    (timing === undefined || replayTimingItems(timing, route) !== undefined)
  );
}

export function restoreCompactedResponsesDeadline(
  context: Context,
  model: Model,
  sessionId: string,
  transcript: CompactedTranscript,
  discardsTiming?: (timingIds: ReadonlySet<string>, newInput: boolean) => boolean,
): Context {
  const first = context.messages.find(
    (message) => message.role === "assistant" && !isEmptyFailedReply(message),
  );
  if (first?.role !== "assistant" || !first.responseId) {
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
  const history = transcript.readHistory(first.responseId);
  if (!history) {
    return context;
  }
  let sameRoute = true;
  for (const prior of history) {
    sameRoute = repliedOnRoute(prior, model, route);
    const archived = replayTimingItems(readResponsesInputReplayState(prior)?.timing, route);
    if (!sameRoute || !prior.responseId || !archived) {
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
  const latest = context.messages.findLast(
    (message) =>
      message.role === "assistant" &&
      !transcript.isArtifactReply(message) &&
      !isEmptyFailedReply(message),
  );
  const newInput =
    sameRoute &&
    latest?.role === "assistant" &&
    repliedOnRoute(latest, model, route) &&
    awaitsReplyToUser(context.messages, transcript.isPlaceholderResult);
  if (
    discardsTiming?.(
      new Set(
        items.flatMap((entry) =>
          isRecord(entry) && isTimingItem(entry.item) ? [entry.item.id] : [],
        ),
      ),
      newInput,
    )
  ) {
    return context;
  }
  throw persistentChainLostError();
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

function messageIdentity(item: Record<string, unknown>): DialogueIdentity {
  const { content, ...envelope } = item;
  const user = item.role === "user";
  const shape = user
    ? envelope
    : {
        ...envelope,
        content: Array.isArray(content)
          ? content.map((part: unknown) =>
              isRecord(part) && part.type === "output_text" && typeof part.text === "string"
                ? { ...part, text: "" }
                : part,
            )
          : typeof content === "string"
            ? ""
            : content,
      };
  return {
    user,
    key: responsesInputFingerprint(projectJsonObject(item)),
    shape: responsesInputFingerprint(projectJsonObject(shape)),
  };
}

function preservesDialogue(
  admitted: readonly DialogueIdentity[],
  candidate: readonly DialogueIdentity[],
) {
  if (admitted.length !== candidate.length) {
    return false;
  }
  const origins = new Map(admitted.map(({ key }) => [key, key]));
  return candidate.every(({ key, shape }, index) => {
    const original = admitted[index];
    if (
      !original ||
      original.shape !== shape ||
      (original.completed && original.key !== key) ||
      (origins.has(key) && origins.get(key) !== original.key)
    ) {
      return false;
    }
    origins.set(key, original.key);
    return true;
  });
}

export function preserveCompactedTransition(
  request: unknown,
  stage: "hook" | "wire",
): (payload: unknown) => unknown {
  const controls = (payload: unknown) => {
    if (!isRecord(payload) || !Array.isArray(payload.input)) {
      return undefined;
    }
    const input: unknown[] = [];
    const dialogue: DialogueIdentity[] = [];
    let position = 0;
    for (const item of payload.input) {
      if (!isRecord(item)) {
        return undefined;
      }
      if (item.type === "configuration_update" || hasTimingType(item)) {
        const control = projectJsonObject(item);
        input.push(stage === "hook" ? [position, control] : control);
      } else if (item.role === "system" || item.role === "developer") {
        continue;
      } else if (stage === "wire") {
        if (item.role === "assistant" || item.role === "user") {
          dialogue.push(messageIdentity(item));
          input.push(item.role);
        } else {
          input.push([item.role ?? item.type, item.call_id ?? null]);
        }
      }
      position++;
    }
    return {
      transition:
        stage === "hook"
          ? input
          : [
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
    if (
      !admitted ||
      !candidate ||
      !projectedJsonEqual(admitted.transition, candidate.transition) ||
      (stage === "wire" && !preservesDialogue(admitted.dialogue, candidate.dialogue))
    ) {
      throw persistentChainLostError();
    }
    return payload;
  };
}

function compactedDialogue(
  input: readonly unknown[],
  completed?: ReadonlyMap<unknown, string>,
  end = input.length,
) {
  const dialogue: Array<DialogueIdentity & { index: number }> = [];
  for (let index = 0; index < end; index++) {
    const item = input[index];
    if (isRecord(item) && (item.role === "user" || item.role === "assistant")) {
      dialogue.push({ ...messageIdentity(item), index, completed: completed?.get(item) });
    }
  }
  return dialogue;
}

function answersEveryCall(input: readonly unknown[]) {
  const unanswered = new Set<unknown>();
  for (const item of input) {
    if (!isRecord(item)) {
      continue;
    }
    if (item.type === "function_call" || item.type === "custom_tool_call") {
      unanswered.add(item.call_id);
    } else if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
      unanswered.delete(item.call_id);
    }
  }
  return unanswered.size === 0;
}

export function matchCompactedDialogue(
  input: readonly unknown[],
  { dialogue: admitted, activation }: CompactedDeadlineEvidence,
  source: "request" | "provider-replay",
): { completed: ReadonlySet<number>; activation?: number } {
  const replay = source === "provider-replay";
  const end = replay
    ? input.findLastIndex((item) => isRecord(item) && item.role === "user") + 1
    : input.length;
  const expected = replay
    ? admitted.slice(0, admitted.findLastIndex((item) => item.user) + 1)
    : admitted;
  const current = compactedDialogue(input, undefined, end);
  const completed = new Set<number>();
  if (!preservesDialogue(expected, current)) {
    return { completed };
  }
  for (const [i, item] of current.entries()) {
    if (expected[i]?.completed) {
      completed.add(item.index);
    }
  }
  const start = activation === undefined ? undefined : current[activation]?.index;
  return {
    completed,
    activation: start !== undefined && answersEveryCall(input.slice(0, start)) ? start : undefined,
  };
}

export function captureCompactedDeadlineEvidence(
  input: ResponseInput,
  completed: ReadonlyMap<ResponseInput[number], string>,
  retainedIds?: ReadonlySet<string>,
  newInput = false,
): CompactedDeadlineEvidence {
  const timingIds = new Set(retainedIds);
  let unanchored = -1;
  let anchor: number | undefined;
  for (const [index, item] of input.entries()) {
    const timing: unknown = item;
    if (!isTimingItem(timing)) {
      continue;
    }
    if (timing.type === "reasoning_deadline") {
      anchor = index;
      break;
    }
    timingIds.add(timing.id);
    unanchored = index;
  }
  const dialogue = compactedDialogue(input, completed);
  const activation = dialogue.findLastIndex(
    ({ user, index }) => user && index < (anchor ?? input.length),
  );
  const start = dialogue[activation]?.index ?? -1;
  const opens =
    start > unanchored &&
    (anchor !== undefined ||
      (newInput &&
        input
          .slice(start)
          .every(
            (item) =>
              "role" in item &&
              (item.role === "user" || item.role === "developer" || item.role === "system"),
          )));
  return { timingIds, dialogue, ...(opens ? { activation } : {}) };
}

export function assertCompactedDeadlineRebuild(
  admitted: CompactedDeadlineEvidence,
  rebuilt: CompactedDeadlineEvidence,
) {
  if (
    !preservesDialogue(admitted.dialogue, rebuilt.dialogue) ||
    admitted.dialogue.some((item, i) => item.completed !== rebuilt.dialogue[i]?.completed) ||
    Array.from(rebuilt.timingIds).some((id) => !admitted.timingIds.has(id))
  ) {
    throw persistentChainLostError();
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
