import {
  projectSessionTerminalReplyMessage,
  readAssistantStreamSegmentIdentity,
  readSessionMessageIdentity,
  type SessionProjectionEntry,
} from "@openclaw/gateway-client/browser";
import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import {
  accumulatedStreamText,
  advanceAccumulatedStreamText,
  trimAccumulatedStreamPrefix,
} from "../../lib/chat/chat-types.ts";
import { extractText } from "../../lib/chat/message-extract.ts";
import { resolveMessageRole } from "../../lib/chat/message-normalizer.ts";
import { hasTerminalRunOutcome, resolveAssistantReplyPhase } from "./chat-assistant-reply.ts";
import { isKeyedAssistantStreamFallbackMessage } from "./chat-thread-run-identity.ts";
import {
  knownStreamCausalInterval,
  lastUserMessageIndex,
  persistedSteerTargetRunId,
  streamCausalInsertIndex,
  streamCausalInterval,
  type StreamCausalBoundaryState,
} from "./stream-causal-boundary.ts";
import { readLiveTerminalRunId } from "./terminal-message-identity.ts";
import type { ToolStreamState } from "./tool-stream-contract.ts";
import {
  createSegmentToolRefReader,
  extractToolMessageRefs,
  resolveLiveToolStreamRefs,
  resolveMatchingLiveToolIdentity,
} from "./tool-stream-identity.ts";

export type StreamSettlement = {
  sessionKey: string;
  runId: string | null;
  phase: "done" | "interrupted";
  pendingReply?: { prefix: string | null; seq?: number };
};

type StreamReconciliationState = StreamCausalBoundaryState &
  ToolStreamState & {
    chatStream: string | null;
    chatStreamStartedAt: number | null;
  };

export type ToolStreamReconciliationState = StreamReconciliationState;

type VisibleAssistantStreamPart = {
  afterUserSendId?: string;
  text: string;
  replacementText: string;
  source: "segment" | "current";
  timestamp: number;
  itemId?: string;
  runId?: string;
  toolCallId?: string;
};

type AssistantMessageVisibility = (message: unknown) => boolean;
type StreamVisibility = (stream: string) => boolean;
type MaterializeVisibleStreamOptions = {
  includeCurrent?: boolean;
  requirePersistedTool?: boolean;
  replacementMessages?: unknown[];
  persistCommentary?: boolean;
  isHiddenAssistantMessage: AssistantMessageVisibility;
  isHiddenStreamText: StreamVisibility;
};

export function unkeyedStreamFallback(message: unknown, runId: string) {
  const fallback = asNullableRecord(asNullableRecord(message)?.openclawStreamFallback);
  return fallback?.runId === runId && !fallback.itemId ? fallback : null;
}

// A full history can identify a finished turn only on the session row. Accept
// its untagged reply after the matching prompt, or in a previously empty chat.
export function hasUnscopedHistoryReply(
  messages: unknown[],
  previous: unknown[],
  runId: string,
): boolean {
  const message = messages.at(-1);
  const identity = readSessionMessageIdentity(message);
  if (
    identity?.role !== "assistant" ||
    identity.runId ||
    identity.isImported ||
    isToolPreamble(message, runId) ||
    resolveAssistantReplyPhase(message) === "commentary" ||
    !extractText(message)?.trim()
  ) {
    return false;
  }
  const interval = knownStreamCausalInterval(messages, runId);
  return interval
    ? interval.end === messages.length
    : lastUserMessageIndex(messages) < 0 &&
        (!previous.length || Boolean(unkeyedStreamFallback(previous[0], runId)));
}

function isToolPreamble(message: unknown, runId: string) {
  return resolveMessageRole(message) === "toolResult" && !hasTerminalRunOutcome(message, runId);
}

export function isSavedStreamReply({ identity, message }: SessionProjectionEntry, runId: string) {
  return (
    identity?.role === "assistant" &&
    identity.runId === runId &&
    !identity.isImported &&
    (identity.id !== null || identity.sequence !== null) &&
    resolveAssistantReplyPhase(message) !== "commentary"
  );
}

export function pendingStreamReply(
  entries: readonly SessionProjectionEntry[],
  runId: string,
  prefix: string | null,
  stream?: string | null,
): { prefix: string | null } | null {
  const latest = entries.findLast((entry) => isSavedStreamReply(entry, runId));
  if (!latest) {
    return { prefix };
  }
  const saved = extractText(latest.message);
  if (
    saved &&
    stream?.trim() &&
    saved !== stream &&
    asNullableRecord(latest.message)?.stopReason === "toolUse"
  ) {
    return { prefix: prefix ?? saved };
  }
  return isToolPreamble(latest.message, runId) ||
    (saved && prefix?.includes(saved) && !hasTerminalRunOutcome(latest.message, runId))
    ? { prefix: prefix ?? saved }
    : null;
}

export function appendTerminalAssistantMessage(
  messages: unknown[],
  message: unknown,
  options?: { persistedRunId: string },
): unknown[] {
  const identity = readSessionMessageIdentity(message);
  const terminalRunId =
    options?.persistedRunId ??
    (identity?.role === "assistant" ? identity.runId : null) ??
    readLiveTerminalRunId(message);
  const interval = streamCausalInterval(messages, terminalRunId ?? undefined);
  if (options) {
    const savedIndex = messages.indexOf(message);
    // Without a prompt the first tagged row may be the draft just after its saved reply.
    if (!identity?.runId && savedIndex >= 0) {
      interval.start = Math.min(interval.start, savedIndex);
    }
    if (savedIndex < interval.start || savedIndex >= interval.end) {
      return messages;
    }
  }
  const savedPreamble = options && isToolPreamble(message, options.persistedRunId);
  const replacesCurrent = !savedPreamble && resolveAssistantReplyPhase(message) !== "commentary";
  const terminalText = extractText(projectSessionTerminalReplyMessage(message))?.trim() ?? "";
  const retained = messages.slice(0, interval.start);
  let insertion: number | undefined;
  let soleCurrent: number | null | undefined;
  let tail = terminalText;
  for (let index = interval.start; index < interval.end; index++) {
    const existing = messages[index];
    if (options && existing === message) {
      continue;
    }
    const fallback = asNullableRecord(asNullableRecord(existing)?.openclawStreamFallback);
    if (
      fallback &&
      !normalizeOptionalString(fallback.itemId) &&
      (!options ||
        (fallback.runId === options.persistedRunId &&
          (typeof fallback.afterSequence !== "number" ||
            !identity?.runId ||
            (identity?.sequence != null && identity.sequence > fallback.afterSequence))))
    ) {
      const text = extractText(existing)?.trim();
      if (fallback.source === "current") {
        if (replacesCurrent && terminalRunId && fallback.runId === terminalRunId) {
          insertion ??= retained.length;
          continue;
        }
        // Without a tool-start event the preamble may still be part of the answer.
        if (savedPreamble && terminalText && text?.startsWith(terminalText)) {
          insertion ??= retained.length;
          const rest = trimAccumulatedStreamPrefix(text, terminalText);
          if (rest) {
            retained.push({
              ...asNullableRecord(existing),
              content: [{ type: "text", text: rest }],
              openclawStreamFallback: { ...fallback, afterSequence: identity?.sequence },
            });
          }
          continue;
        }
        soleCurrent = soleCurrent === undefined ? retained.length : null;
      }
      if (text && tail.startsWith(text)) {
        insertion ??= retained.length;
        tail = tail.slice(text.length).trimStart();
        continue;
      }
    }
    retained.push(existing);
  }
  if (options && insertion === undefined) {
    return messages;
  }
  if (insertion === undefined && soleCurrent != null) {
    retained[soleCurrent] = message;
  } else {
    const steer = terminalRunId
      ? retained.findLastIndex((entry) => persistedSteerTargetRunId(entry) === terminalRunId)
      : -1;
    retained.splice(Math.max(insertion ?? retained.length, steer + 1), 0, message);
  }
  return retained.concat(messages.slice(interval.end));
}

function visibleAssistantStreamText(
  stream: string | null,
  isHiddenStreamText: StreamVisibility,
): string | null {
  if (!stream?.trim() || isHiddenStreamText(stream)) {
    return null;
  }
  return stream;
}

export function visibleAssistantStreamParts(
  state: StreamReconciliationState,
  opts: Pick<MaterializeVisibleStreamOptions, "includeCurrent" | "isHiddenStreamText">,
  liveToolRefs = resolveLiveToolStreamRefs(state),
): VisibleAssistantStreamPart[] {
  const parts: VisibleAssistantStreamPart[] = [];
  let previousText: string | null = null;
  const segments = state.chatStreamSegments;
  const readToolRef = createSegmentToolRefReader(liveToolRefs);
  for (const segment of segments) {
    const { itemId, callId, runId, indexed } = readToolRef(segment);
    const visible = visibleAssistantStreamText(
      itemId ? segment.text : trimAccumulatedStreamPrefix(segment.text, previousText),
      opts.isHiddenStreamText,
    );
    if (visible && segment.persisted !== true) {
      parts.push({
        text: visible,
        replacementText: segment.text,
        source: "segment",
        timestamp: asFiniteNumber(segment.ts) ?? Date.now(),
        itemId,
        runId: runId ?? indexed?.runId,
        toolCallId: callId ?? indexed?.id,
        afterUserSendId: segment.afterUserSendId,
      });
    }
    if (!itemId) {
      previousText = advanceAccumulatedStreamText(previousText, segment.text);
    }
  }
  if (opts.includeCurrent !== false && typeof state.chatStream === "string") {
    const visible = visibleAssistantStreamText(
      trimAccumulatedStreamPrefix(state.chatStream, previousText),
      opts.isHiddenStreamText,
    );
    if (visible) {
      parts.push({
        text: visible,
        replacementText: state.chatStream,
        source: "current",
        timestamp: state.chatStreamStartedAt ?? Date.now(),
        runId: state.chatRunId ?? undefined,
      });
    }
  }
  return parts;
}

export function visibleCurrentAssistantStreamTail(
  state: StreamReconciliationState,
  isHiddenStreamText: StreamVisibility,
): string | null {
  if (typeof state.chatStream !== "string") {
    return null;
  }
  const segments = state.chatStreamSegments;
  const previousText = accumulatedStreamText(segments);
  return visibleAssistantStreamText(
    trimAccumulatedStreamPrefix(state.chatStream, previousText),
    isHiddenStreamText,
  );
}

function hasAssistantStreamPartReplacement(
  messages: unknown[],
  part: VisibleAssistantStreamPart,
  isHiddenAssistantMessage: AssistantMessageVisibility,
  interval = streamCausalInterval(messages, part.runId),
): boolean {
  const rows = messages.slice(interval.start, interval.end);
  if (part.itemId) {
    return rows.some((message) => {
      const identity = readAssistantStreamSegmentIdentity(message);
      return (
        identity !== undefined &&
        identity.itemId === part.itemId &&
        (!identity.runId || !part.runId || identity.runId === part.runId)
      );
    });
  }
  const persistedTexts = rows.map((message) => {
    const identity = readSessionMessageIdentity(message);
    if (
      (identity?.role && identity.role !== "assistant") ||
      (identity?.runId && part.runId && identity.runId !== part.runId) ||
      isHiddenAssistantMessage(message) ||
      isKeyedAssistantStreamFallbackMessage(message)
    ) {
      return null;
    }
    return extractText(message)?.trim() ?? null;
  });
  return [part.replacementText, part.text].some((text) => {
    const candidate = text.trim();
    if (!candidate) {
      return false;
    }
    let tail = candidate;
    for (const saved of persistedTexts) {
      if (!saved) {
        continue;
      }
      if (saved.startsWith(tail)) {
        return true;
      }
      if (tail.startsWith(saved)) {
        tail = tail.slice(saved.length).trimStart();
      } else if (tail !== candidate) {
        break;
      }
    }
    return false;
  });
}

function hasVisibleAssistantMessageAfterUser(
  messages: unknown[],
  isHiddenAssistantMessage: AssistantMessageVisibility,
): boolean {
  const startIndex = lastUserMessageIndex(messages) + 1;
  return messages.slice(startIndex).some((message) => {
    const role = normalizeLowercaseStringOrEmpty(asNullableRecord(message)?.role);
    if (role !== "assistant" || isHiddenAssistantMessage(message)) {
      return false;
    }
    return Boolean(extractText(message)?.trim());
  });
}

export function historyReplacedVisibleStream(
  messages: unknown[],
  parts: VisibleAssistantStreamPart[],
  opts: Pick<MaterializeVisibleStreamOptions, "isHiddenAssistantMessage" | "persistCommentary">,
): boolean {
  const required = opts.persistCommentary ? parts : parts.filter((part) => !part.itemId);
  return (
    parts.length > 0 &&
    (required.length > 0 ||
      hasVisibleAssistantMessageAfterUser(messages, opts.isHiddenAssistantMessage)) &&
    required.every((part) =>
      hasAssistantStreamPartReplacement(messages, part, opts.isHiddenAssistantMessage),
    )
  );
}

export function terminalMessageReplacesVisibleStream(
  message: unknown,
  state: StreamReconciliationState,
  opts: Pick<MaterializeVisibleStreamOptions, "isHiddenStreamText">,
): boolean {
  const terminalText = extractText(projectSessionTerminalReplyMessage(message))?.trim();
  if (!terminalText) {
    return false;
  }
  let end: number | undefined;
  for (const part of visibleAssistantStreamParts(state, {
    isHiddenStreamText: opts.isHiddenStreamText,
  })) {
    if (part.itemId) {
      continue;
    }
    const text = part.text.trim();
    const index = terminalText.indexOf(text, end);
    if (index < 0 || (end === undefined && index !== 0)) {
      return false;
    }
    end = index + text.length;
  }
  return end !== undefined;
}

function messageTimestampMs(message: unknown): number | null {
  const record = asNullableRecord(message);
  return asFiniteNumber(record?.timestamp) ?? asFiniteNumber(record?.ts) ?? null;
}

export function materializeVisibleStreamState(
  messages: unknown[],
  state: StreamReconciliationState,
  opts: MaterializeVisibleStreamOptions,
): unknown[] {
  let nextMessages = messages;
  const persistCommentary = opts.persistCommentary === true;
  const replacementMessages = opts.replacementMessages;
  const liveToolRefs = resolveLiveToolStreamRefs(state);
  for (const part of visibleAssistantStreamParts(state, opts, liveToolRefs)) {
    if (!persistCommentary && part.itemId) {
      continue;
    }
    const replacementCandidates = replacementMessages?.length
      ? [...nextMessages, ...replacementMessages]
      : nextMessages;
    const replacementInterval = streamCausalInterval(replacementCandidates, part.runId);
    if (
      hasAssistantStreamPartReplacement(
        replacementCandidates,
        part,
        opts.isHiddenAssistantMessage,
        replacementInterval,
      )
    ) {
      continue;
    }
    const interval =
      replacementCandidates === nextMessages && !part.afterUserSendId
        ? replacementInterval
        : streamCausalInterval(nextMessages, part.runId, part.afterUserSendId);
    let toolIndex = -1;
    if (part.source === "segment" && part.toolCallId) {
      const selectedToolIdentity = resolveMatchingLiveToolIdentity(
        { id: part.toolCallId, runId: part.runId },
        liveToolRefs,
      );
      if (selectedToolIdentity) {
        for (let index = interval.start; index < interval.end; index++) {
          if (
            extractToolMessageRefs(nextMessages[index]).some(
              (ref) => resolveMatchingLiveToolIdentity(ref, liveToolRefs) === selectedToolIdentity,
            )
          ) {
            toolIndex = index;
            break;
          }
        }
      }
    }
    if (opts.requirePersistedTool && toolIndex < 0) {
      continue;
    }
    const insertIndex =
      part.source === "segment"
        ? streamCausalInsertIndex(
            nextMessages,
            part.timestamp,
            interval.start,
            toolIndex >= 0 ? toolIndex : interval.end,
            messageTimestampMs,
          )
        : interval.end;
    const streamMessage = createStreamFallback(nextMessages, insertIndex, part);
    nextMessages = nextMessages.toSpliced(insertIndex, 0, streamMessage);
  }
  return nextMessages;
}

export function createStreamFallback(
  messages: unknown[],
  insertIndex: number,
  part: VisibleAssistantStreamPart,
) {
  let afterSequence: number | null | undefined;
  for (let i = insertIndex - 1; i >= 0 && afterSequence == null; i--) {
    afterSequence = readSessionMessageIdentity(messages[i])?.sequence;
  }
  return {
    role: "assistant",
    content: [{ type: "text", text: part.text }],
    timestamp: part.timestamp,
    openclawStreamFallback: {
      replacementText: part.replacementText,
      source: part.source,
      ...(part.itemId ? { itemId: part.itemId } : {}),
      ...(part.toolCallId ? { toolCallId: part.toolCallId } : {}),
      ...(part.runId ? { runId: part.runId } : {}),
      ...(afterSequence == null ? {} : { afterSequence }),
    },
  };
}
