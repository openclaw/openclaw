import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { streamSegmentHasItemId, type ChatStreamSegment } from "../../lib/chat/chat-types.ts";
import { isPendingSendMessage } from "./chat-thread-item-identity.ts";

export type StreamCausalBoundaryState = {
  sessionKey?: string;
  chatMessages?: unknown[];
  chatRunId?: string | null;
  chatStreamSegments?: ChatStreamSegment[];
};

type StreamRolloverState = Pick<
  import("./tool-stream-contract.ts").ToolStreamHost,
  "sessionKey" | "chatRunId" | "chatStream" | "chatRunClock" | "chatStreamSegments"
>;

export function validRunStart(...values: unknown[]) {
  const now = Date.now();
  const starts = values.filter((v): v is number => typeof v === "number" && v > 0 && v <= now);
  return starts.length ? Math.min(...starts) : null;
}

export function matchingRunClock(state: Partial<StreamRolloverState>, runId = state.chatRunId) {
  const clock = state.chatRunClock;
  const matches = clock && clock.sessionKey === state.sessionKey && clock.runId === runId;
  return matches && validRunStart(clock.startedAt) ? clock : null;
}

export function ownedRunStart(state: Partial<StreamRolloverState>, runId = state.chatRunId) {
  const clock = matchingRunClock(state, runId);
  return clock?.provisional ? null : (clock?.startedAt ?? null);
}

export function clearChatRunClock(host: Partial<StreamRolloverState>, runId?: string | null) {
  const clock = host.chatRunClock;
  if (!runId || clock?.sessionKey !== host.sessionKey || clock?.runId === runId) {
    host.chatRunClock = null;
  }
}

export function replaceChatStream(
  state: Pick<StreamRolloverState, "chatRunId" | "chatStream" | "chatStreamSegments">,
  text: string | null,
): void {
  const segments = state.chatStreamSegments?.filter(
    (segment) =>
      !state.chatRunId || segment.runId !== state.chatRunId || streamSegmentHasItemId(segment),
  );
  if (segments?.length !== state.chatStreamSegments?.length) {
    state.chatStreamSegments = segments;
  }
  state.chatStream = text;
}

export function lastUserMessageIndex(messages: unknown[], beforeIndex = messages.length): number {
  for (let index = beforeIndex - 1; index >= 0; index -= 1) {
    if (normalizeLowercaseStringOrEmpty(asNullableRecord(messages[index])?.role) === "user") {
      return index;
    }
  }
  return -1;
}

export function steerTargetRunId(message: unknown): string | undefined {
  const metadata = asNullableRecord(asNullableRecord(message)?.["__openclaw"]);
  return normalizeOptionalString(metadata?.steerTargetRunId);
}

export function persistedSteerTargetRunId(message: unknown): string | null {
  return isPendingSendMessage(message) ? null : (steerTargetRunId(message) ?? null);
}

function inputBelongsToRun(message: unknown, runId: string) {
  const identity = readSessionMessageIdentity(message);
  return (
    identity?.role === "user" &&
    (identity.runId === runId || persistedSteerTargetRunId(message) === runId)
  );
}

export function observedRunInputSendId(
  messages: unknown[] | undefined,
  runId: string,
): string | undefined {
  const input = messages?.findLast((message) => inputBelongsToRun(message, runId));
  return readSessionMessageIdentity(input)?.sendId ?? undefined;
}

export function knownStreamCausalInterval(
  messages: unknown[],
  runId?: string,
  afterUserSendId?: string,
): { start: number; end: number } | null {
  const inputIndex = afterUserSendId
    ? messages.findIndex(
        (message) => readSessionMessageIdentity(message)?.sendId === afterUserSendId,
      )
    : -1;
  const startIndex =
    inputIndex >= 0
      ? inputIndex
      : runId
        ? messages.findIndex((message) => inputBelongsToRun(message, runId))
        : -1;
  if (
    afterUserSendId &&
    inputIndex < 0 &&
    startIndex >= 0 &&
    persistedSteerTargetRunId(messages[startIndex]) === runId
  ) {
    return { start: 0, end: startIndex };
  }
  const runOutputIndex =
    startIndex < 0 && runId
      ? messages.findIndex((message) => readSessionMessageIdentity(message)?.runId === runId)
      : -1;
  if (startIndex >= 0 || runOutputIndex >= 0 || afterUserSendId) {
    const start = startIndex >= 0 ? startIndex + 1 : Math.max(runOutputIndex, 0);
    const end = messages.findIndex(
      (message, index) =>
        index >= start &&
        readSessionMessageIdentity(message)?.role === "user" &&
        (inputIndex >= 0 || persistedSteerTargetRunId(message) !== runId),
    );
    return { start, end: end >= 0 ? end : messages.length };
  }
  return null;
}

export function streamCausalInterval(
  messages: unknown[],
  runId?: string,
  afterUserSendId?: string,
): { start: number; end: number } {
  return (
    knownStreamCausalInterval(messages, runId, afterUserSendId) ?? {
      start: lastUserMessageIndex(messages) + 1,
      end: messages.length,
    }
  );
}

export function streamCausalInsertIndex(
  messages: unknown[],
  desiredTimestamp: number,
  startIndex: number,
  endIndex: number,
  readTimestamp: (message: unknown) => number | null,
): number {
  for (let index = startIndex; index < endIndex; index++) {
    const timestamp = readTimestamp(messages[index]);
    if (timestamp != null && timestamp > desiredTimestamp) {
      return index;
    }
  }
  return endIndex;
}

export function retainPersistedStreamPrefix(
  host: StreamRolloverState,
  text = host.chatStream,
): void {
  if (text?.trim() && host.chatRunId) {
    host.chatStreamSegments = [
      ...(host.chatStreamSegments ?? []),
      {
        text,
        ts: ownedRunStart(host) ?? Date.now(),
        runId: host.chatRunId,
        persisted: true,
      },
    ];
  }
  if (text === host.chatStream) {
    host.chatStream = null;
  }
}
