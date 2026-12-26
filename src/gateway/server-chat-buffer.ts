import { createHash, randomUUID } from "node:crypto";
import type { AgentAssistantSourceReceipt } from "../infra/agent-events.js";
import { mergeAssistantText, type AssistantTextSnapshot } from "./agent-event-assistant-text.js";
import {
  capLiveAssistantText,
  MAX_LIVE_CHAT_BUFFER_CHARS,
  type createLiveAssistantTextProjection,
} from "./live-chat-projector.js";

type SourceCommit = Readonly<{
  receipt: AgentAssistantSourceReceipt;
  messageId?: string;
  messageSeq: number | null | undefined;
}>;

function matchesCommit(commit: SourceCommit | undefined, source: AgentAssistantSourceReceipt) {
  return (
    commit?.receipt === source &&
    commit.messageId === source.committedMessageId &&
    commit.messageSeq === source.committedMessageSeq
  );
}

export type ChatRunBufferState = {
  liveTextEpoch?: {
    transcriptHandoff?: true;
    terminalReply?: { occurrence: string; idempotencyKey?: string };
  };
  supersededReceipts?: Set<string>;
  rawBuffer?: string;
  rawOffset?: number;
  assistantItems?: Map<
    string | symbol | undefined,
    {
      committed?: true;
      receiptKey?: string;
      receiptId?: string;
      revision?: "pre-tool" | "replacement";
      source?: AgentAssistantSourceReceipt;
      lastCommit?: SourceCommit;
      deferredReply?: { length: number; digest: string; idempotencyKey?: string };
      published?: boolean;
      start?: number;
      end?: number | null;
      scope?: number;
      publishThinkingReceipt?: (messageId: string, sessionKey?: string, sessionId?: string) => void;
    }
  >;
  assistantScope?: AssistantTextSnapshot["scope"];
  assistantScopeOffset?: number;
  assistantSnapshot?: string;
  assistantOccurrenceId?: string;
  managedMediaUrls?: Set<string>;
  display?: {
    projector: ReturnType<typeof createLiveAssistantTextProjection>;
    current: ReturnType<ReturnType<typeof createLiveAssistantTextProjection>["replace"]>;
    pendingRawDelta?: string | null;
    reset?: boolean;
    textScope?: AssistantTextSnapshot["scope"];
    toolTextAfterSeq?: number;
    unsentDelta: string | null;
    sentText?: string;
  };
};

type BufferInput = Parameters<typeof mergeAssistantText>[1];

export const replyDigest = (text: string) =>
  createHash("sha256").update(text, "utf16le").digest("hex");

export function retireTerminalReply(record: ChatRunBufferState) {
  const reply = record.liveTextEpoch?.terminalReply;
  if (reply) {
    if (reply.idempotencyKey) {
      (record.supersededReceipts ??= new Set()).add(reply.idempotencyKey);
    }
    record.liveTextEpoch = { transcriptHandoff: true };
  }
}

const invalidateRange = (item: { start?: number; end?: number | null }) => {
  delete item.start;
  item.end = null;
};

export const bufferVisibleText = (record: ChatRunBufferState, keepOccurrence?: string) => {
  const text = record.rawBuffer ?? "";
  const offset = record.rawOffset ?? 0;
  const items = [...(record.assistantItems?.values() ?? [])]
    .filter((item) => typeof item.end === "number" && item.end > offset)
    .toSorted((a, b) => (a.start ?? 0) - (b.start ?? 0));
  const kept = keepOccurrence ? record.assistantItems?.get(keepOccurrence) : undefined;
  const retired = (item: (typeof items)[number]) =>
    item !== kept && item.committed && item.published !== false;
  if (!items.some(retired)) {
    return text;
  }
  let visible = "";
  let cursor = offset;
  let gap = "";
  let scope: number | undefined;
  for (const item of items) {
    if (typeof item.end !== "number") {
      continue;
    }
    const start = Math.max(offset, item.start ?? 0);
    gap += text.slice(cursor - offset, start - offset);
    cursor = Math.max(cursor, item.end);
    if (retired(item)) {
      continue;
    }
    let part = text.slice(start - offset, item.end - offset);
    if (!part) {
      continue;
    }
    if (!visible && (item.start ?? 0) > offset) {
      part = part.replace(/^\n{1,2}/, "");
    } else if (visible && scope !== item.scope) {
      const trailing = visible.endsWith("\n\n") ? 2 : visible.endsWith("\n") ? 1 : 0;
      const leading = part.startsWith("\n\n") ? 2 : part.startsWith("\n") ? 1 : 0;
      visible += "\n".repeat(Math.max(0, 2 - trailing - leading));
    } else if (visible) {
      visible += gap;
    }
    visible += part;
    gap = "";
    scope = item.scope;
  }
  return visible;
};

export const updateBuffer = (
  record: ChatRunBufferState,
  input: BufferInput,
  source?: AgentAssistantSourceReceipt,
  appendBase?: string,
) => {
  const sourceId = source ? (source.itemId ??= randomUUID()) : undefined;
  const scopeId = sourceId ?? input.itemId;
  const itemId = sourceId ?? input.occurrenceId ?? scopeId;
  const display = record.display;
  if (input.managedMediaUrls?.length) {
    const urls = (record.managedMediaUrls ??= new Set<string>());
    const previousSize = urls.size;
    input.managedMediaUrls.forEach((url) => urls.add(url));
    if (display && urls.size !== previousSize) {
      display.reset = true;
    }
  }
  const previous = record.rawBuffer ?? "";
  const items = (record.assistantItems ??= new Map());
  if (source) {
    retireSource(record, source);
  }
  const previousOccurrence = items.get(record.assistantOccurrenceId);
  const anonymous = itemId ? items.get(undefined) : undefined;
  if (anonymous) {
    items.set(Symbol("anonymous assistant interval"), anonymous);
    items.delete(undefined);
  }
  const retainedOffset = record.rawOffset ?? 0;
  const oldScope = record.assistantScope;
  const sameItem = scopeId !== undefined && scopeId === oldScope?.itemId;
  const previousEnd = retainedOffset + previous.length;
  const canAppendRawDelta =
    previous.length === 0 ||
    (previousOccurrence !== undefined &&
      !previousOccurrence.committed &&
      previousOccurrence.end === previousEnd &&
      (previousOccurrence.start ?? previousEnd) < previousEnd);
  const oldScopeOffset = record.assistantScopeOffset;
  const delta = input.delta ?? "";
  const append =
    previous.length + delta.length <= MAX_LIVE_CHAT_BUFFER_CHARS &&
    (!scopeId ||
      (sameItem &&
        oldScope &&
        previous.length - oldScope.prefix.length - oldScope.separatorLength >= 2)) &&
    (input.text === undefined ||
      (!input.replace &&
        sameItem &&
        retainedOffset === 0 &&
        appendBase !== undefined &&
        appendBase === record.assistantSnapshot &&
        input.text.length === appendBase.length + delta.length &&
        !/^[\uDC00-\uDFFF]/u.test(delta)));
  const snapshot = append
    ? undefined
    : mergeAssistantText({ text: previous, scope: oldScope }, input, "live", scopeId);
  const merged = snapshot
    ? snapshot.text
    : input.text !== undefined && !oldScope?.prefix && !oldScope?.separatorLength
      ? input.text
      : previous + delta;
  const mergedScope = snapshot ? snapshot.scope : scopeId ? oldScope : undefined;
  const appendedText = snapshot ? snapshot.appendedText : delta;
  const resetSource =
    (!itemId && appendedText === undefined) || (input.replace && input.replaceable && !sameItem);
  const sourceOffset =
    resetSource || (!scopeId && merged === input.text)
      ? 0
      : sameItem &&
          input.text !== undefined &&
          mergedScope &&
          oldScopeOffset !== undefined &&
          retainedOffset > oldScopeOffset
        ? Math.min(
            retainedOffset,
            oldScopeOffset - mergedScope.prefix.length - mergedScope.separatorLength,
          )
        : retainedOffset;
  const end = sourceOffset + merged.length;
  const scopeOffset = mergedScope
    ? sameItem && input.text === undefined
      ? oldScopeOffset
      : sourceOffset + mergedScope.prefix.length + mergedScope.separatorLength
    : undefined;
  let commonEnd = Math.min(retainedOffset, end);
  if (
    appendedText !== undefined ||
    (mergedScope && mergedScope !== oldScope && mergedScope.prefix === previous)
  ) {
    commonEnd = previousEnd;
  } else {
    const limit = Math.min(previousEnd, end);
    if (
      previous &&
      end >= previousEnd &&
      merged.slice(retainedOffset - sourceOffset, previousEnd - sourceOffset) === previous
    ) {
      commonEnd = previousEnd - 1;
    }
    while (commonEnd < limit) {
      const point = previous.codePointAt(commonEnd - retainedOffset);
      if (point !== merged.codePointAt(commonEnd - sourceOffset)) {
        break;
      }
      commonEnd += point !== undefined && point > 0xffff ? 2 : 1;
    }
  }
  const replacing = commonEnd < previousEnd;
  if (resetSource) {
    for (const observed of items.values()) {
      if (observed.end !== undefined) {
        invalidateRange(observed);
      }
    }
  } else if (replacing || input.replace) {
    for (const observed of items.values()) {
      if (typeof observed.end === "number") {
        observed.end = Math.min(observed.end, commonEnd);
        observed.start = Math.min(observed.start ?? 0, commonEnd);
      }
    }
  }
  const scope = sameItem
    ? (previousOccurrence?.scope ?? scopeOffset)
    : (scopeOffset ?? sourceOffset);
  let item = items.get(itemId);
  if (!item) {
    items.set(itemId, (item = {}));
  }
  const start = resetSource
    ? (scopeOffset ?? 0)
    : sameItem
      ? Math.max(scopeOffset ?? 0, Math.min(item.start ?? previousEnd, commonEnd))
      : (scopeOffset ?? item.start ?? commonEnd);
  const previousSource = item.source;
  item.source = source;
  item.start = start;
  item.end = end;
  item.scope = scope;
  record.assistantScope = mergedScope;
  record.assistantScopeOffset = scopeOffset;
  record.assistantOccurrenceId = itemId;
  const text = snapshot ? capLiveAssistantText(snapshot) : merged;
  record.rawOffset = end - text.length;
  record.assistantSnapshot = record.rawOffset === 0 && scopeId ? input.text : undefined;
  record.rawBuffer = text;
  const saved = record.liveTextEpoch?.terminalReply;
  const rewritten = text !== previous || Boolean(record.rawOffset);
  const replacement =
    (source && previousSource && source !== previousSource) ||
    (rewritten && (item.revision === "pre-tool" || (saved && itemId === saved.occurrence)));
  if (saved && (itemId !== saved.occurrence || replacement)) {
    retireTerminalReply(record);
  }
  if (replacement) {
    items.set(itemId, {
      ...item,
      revision: "replacement",
      deferredReply: undefined,
      receiptKey: undefined,
      receiptId: undefined,
      committed: undefined,
      published: undefined,
    });
  } else if (
    item.deferredReply &&
    source &&
    itemId &&
    !record.rawOffset &&
    item.revision !== "pre-tool" &&
    matchesCommit(item.lastCommit, source)
  ) {
    const reply = item.deferredReply;
    if (end - start === reply.length && replyDigest(text.slice(start)) === reply.digest) {
      record.liveTextEpoch = {
        transcriptHandoff: item.published === false ? undefined : true,
        terminalReply: { occurrence: itemId, idempotencyKey: reply.idempotencyKey },
      };
      delete item.deferredReply;
    }
  }
  if (display) {
    display.reset ||=
      text.length !== merged.length ||
      input.replace === true ||
      replacing ||
      item.committed === true;
    display.pendingRawDelta =
      appendedText !== undefined &&
      display.pendingRawDelta !== null &&
      !display.reset &&
      canAppendRawDelta
        ? (display.pendingRawDelta ?? "") + appendedText
        : null;
  }
  return text.length;
};

export const retireBuffer = (record: ChatRunBufferState, itemIds: readonly string[]) => {
  const items = (record.assistantItems ??= new Map());
  let changed = false;
  for (const itemId of itemIds) {
    const item = items.get(itemId);
    if (item?.committed) {
      continue;
    }
    changed ||= typeof item?.end === "number";
    items.set(itemId, { ...item, committed: true });
  }
  if (changed && record.display) {
    record.display.reset = true;
  }
  return changed;
};

export const isSupersededSource = (
  record: ChatRunBufferState,
  source: AgentAssistantSourceReceipt,
) => {
  const item = record.assistantItems?.get(source.itemId);
  return !item?.committed && matchesCommit(item?.lastCommit, source);
};

export const retireSource = (
  record: ChatRunBufferState | undefined,
  source: AgentAssistantSourceReceipt,
) => {
  if (!record || source.committedMessageSeq === undefined || isSupersededSource(record, source)) {
    return false;
  }
  return retireBuffer(record, [(source.itemId ??= randomUUID())]);
};
