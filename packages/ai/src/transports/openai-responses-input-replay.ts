import type { AssistantMessage, Context, Model } from "@openclaw/llm-core";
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

export function readResponsesInputReplayState(message: AssistantMessage) {
  const replay =
    "openclawResponsesInputReplay" in message ? message.openclawResponsesInputReplay : undefined;
  return isRecord(replay) ? replay : undefined;
}

function readResponsesInputReplay(message: AssistantMessage): ResponsesInputReplay | undefined {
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
};

export function restoreCompactedResponsesDeadline(
  context: Context,
  model: Model,
  sessionId: string,
  readHistory: (responseId: string) => readonly AssistantMessage[] | undefined,
  discardsTiming?: (timingIds: ReadonlySet<string>) => boolean,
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
    discardsTiming?.(
      new Set(
        items.flatMap((entry) =>
          isRecord(entry) && isTimingItem(entry.item) ? [entry.item.id] : [],
        ),
      ),
    )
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
      throw new Error(
        "Persistent lost the response chain. Check completed tool actions before starting another turn.",
      );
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

export function matchCompletedReplies(
  input: readonly unknown[],
  admitted: CompactedDeadlineEvidence["dialogue"],
  source: "request" | "provider-replay",
): ReadonlySet<number> {
  const replay = source === "provider-replay";
  const end = replay
    ? input.findLastIndex((item) => isRecord(item) && item.role === "user") + 1
    : input.length;
  const expected = replay
    ? admitted.slice(0, admitted.findLastIndex((item) => item.user) + 1)
    : admitted;
  const current = compactedDialogue(input, undefined, end);
  const matches = new Set<number>();
  if (preservesDialogue(expected, current)) {
    for (const [i, item] of current.entries()) {
      if (expected[i]?.completed) {
        matches.add(item.index);
      }
    }
  }
  return matches;
}

export function captureCompactedDeadlineEvidence(
  input: ResponseInput,
  completed: ReadonlyMap<ResponseInput[number], string>,
  retainedIds?: ReadonlySet<string>,
): CompactedDeadlineEvidence {
  const timingIds = new Set(retainedIds);
  for (const item of input) {
    const timing: unknown = item;
    if (!isTimingItem(timing)) {
      continue;
    }
    if (timing.type === "reasoning_deadline") {
      break;
    }
    timingIds.add(timing.id);
  }
  return { timingIds, dialogue: compactedDialogue(input, completed) };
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
    throw new Error(
      "Persistent lost the response chain. Check completed tool actions before starting another turn.",
    );
  }
}

/** Reconstruct delivery order without rewriting durable local completion events. */
export function createResponsesInputReplay(
  context: ProviderReplayContext,
  completedReplies?: Map<ResponseInput[number], string>,
) {
  const starts = new Map<string, ResponseInput[number]>();
  const ends = new Map<string, ResponseInput[number]>();
  const fingerprints = new Map<ResponseInput[number], string>();
  const fingerprint = (item: ResponseInput[number]) => {
    const value = fingerprints.get(item) ?? responsesInputFingerprint(item);
    fingerprints.set(item, value);
    return value;
  };
  return (input: ResponseInput, output: ResponseInput, message: AssistantMessage) => {
    const key = message.turnId || message.responseId;
    const offset = input.length;
    if (completedReplies && message.stopReason === "stop" && message.endTurn !== false) {
      const source = JSON.stringify([
        message.provider,
        message.api,
        message.model,
        message.turnId,
        message.responseId,
      ]);
      for (const item of output) {
        if ("role" in item && item.role === "assistant") {
          completedReplies.set(item, source);
        }
      }
    }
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
