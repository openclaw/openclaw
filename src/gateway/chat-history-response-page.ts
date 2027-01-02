import { constants as zlibConstants, deflateRawSync } from "node:zlib";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { composeTranscriptDisplay } from "../chat/transcript-display-position.js";
import { readLegacyCompactionMetrics } from "../config/sessions/legacy-compaction-history.js";
import type {
  ChatHistoryPage,
  ChatHistoryPageParams,
  ChatHistoryResponsePage,
} from "../config/sessions/session-history-types.js";
import { jsonUtf8Bytes } from "../infra/json-utf8-bytes.js";
import { isSavedChatAnswer, resolveSavedAssistantPhase } from "../shared/chat-message-content.js";
import { isTranscriptOnlyOpenClawAssistantModel } from "../shared/transcript-only-openclaw-assistant.js";
import { isNormalizedMessageChannel } from "../utils/message-channel-core.js";
import { mapChatDisplayMessages } from "./chat-display-projection.map.js";
import {
  CHAT_HISTORY_ACTIVITY_FRAMING_BYTES,
  CHAT_HISTORY_MAX_SINGLE_MESSAGE_BYTES,
  buildOversizedHistoryPlaceholder,
  createChatHistoryActivityProjection,
  createChatHistoryByteCounter,
  replaceOversizedChatHistoryMessages,
} from "./chat-history-budget.js";
import { resolveChatHistoryPageCursors } from "./chat-history-page-cursor.js";
import {
  readChatHistoryMessageId,
  readChatHistoryMessageSeq,
  readChatHistoryPaginationKey,
} from "./session-history-tail.js";
type MessageSequences = Record<string, number> | ((message: unknown) => number | undefined);

function readPageMessageSequence(message: unknown, messageSequences?: MessageSequences) {
  if (typeof messageSequences === "function") {
    return messageSequences(message);
  }
  return (
    messageSequences?.[readChatHistoryPaginationKey(message) ?? ""] ??
    readChatHistoryMessageSeq(message)
  );
}

export function enrichChatHistoryCompactionMarkers(
  messages: unknown[],
  entry: ChatHistoryPageParams["entry"],
  metrics = readLegacyCompactionMetrics(entry),
): unknown[] {
  if (metrics.length === 0) {
    return messages;
  }
  const checkpointByEntryId = new Map(metrics.map((metric) => [metric.entryId, metric]));
  return mapChatDisplayMessages(messages, (message) => {
    const record = asOptionalRecord(message);
    const metadata = asOptionalRecord(record?.["__openclaw"]);
    if (metadata?.kind !== "compaction" || typeof metadata.id !== "string") {
      return message;
    }
    const checkpoint = checkpointByEntryId.get(metadata.id);
    if (!checkpoint) {
      return message;
    }
    const tokensBefore = checkpoint.tokensBefore;
    const tokensAfter = checkpoint.tokensAfter;
    if (tokensBefore === undefined && tokensAfter === undefined) {
      return message;
    }
    return {
      ...record,
      __openclaw: {
        ...metadata,
        ...(tokensBefore !== undefined ? { tokensBefore } : {}),
        ...(tokensAfter !== undefined ? { tokensAfter } : {}),
      },
    };
  });
}

function resolveChatHistoryMessageGroup(
  messages: unknown[],
  index: number,
  messageCost: (message: unknown) => number,
  messageSequences?: MessageSequences,
  maxCost = Infinity,
) {
  const seq = readPageMessageSequence(messages[index], messageSequences);
  let start = index;
  let end = index + 1;
  let cost = messageCost(messages[index]);
  if (seq !== undefined) {
    while (start > 0 && readPageMessageSequence(messages[start - 1], messageSequences) === seq) {
      start -= 1;
      if (cost <= maxCost) {
        cost += messageCost(messages[start]);
      }
    }
    while (
      end < messages.length &&
      readPageMessageSequence(messages[end], messageSequences) === seq
    ) {
      if (cost <= maxCost) {
        cost += messageCost(messages[end]);
      }
      end += 1;
    }
  }
  return { start, end, cost, messages, sourceStart: start, sourceEnd: end, needsRegroup: false };
}

function selectChatHistoryResponsePage(
  historyPage: ChatHistoryPage,
  {
    entry: historyEntry,
    compactionMetrics,
    maxHistoryBytes,
    responseHistoryBytes = maxHistoryBytes,
    boundedTail,
    includeAssistantPhase,
    messageId,
  }: Pick<
    ChatHistoryPageParams,
    | "entry"
    | "compactionMetrics"
    | "maxHistoryBytes"
    | "responseHistoryBytes"
    | "boundedTail"
    | "includeAssistantPhase"
    | "messageId"
  >,
  messageSequences: MessageSequences | undefined = historyPage.pagination?.messageSequences ??
    historyPage.anchor?.messageSequences,
  measureJsonBytes = jsonUtf8Bytes,
) {
  const normalized = enrichChatHistoryCompactionMarkers(
    historyPage.messages,
    historyEntry,
    compactionMetrics,
  );
  const activity = createChatHistoryActivityProjection(normalized, historyPage.activity);
  const byteCounter = createChatHistoryByteCounter(activity, measureJsonBytes);
  const maxCost =
    responseHistoryBytes - (1 + (activity.size ? CHAT_HISTORY_ACTIVITY_FRAMING_BYTES : 0));
  const messageCost = (message: unknown) => byteCounter.messageBytes(message) + 1;
  const maxSingleMessageBytes = Math.min(CHAT_HISTORY_MAX_SINGLE_MESSAGE_BYTES, maxCost - 1);
  const placeholder = (message: unknown) => {
    const marker = buildOversizedHistoryPlaceholder(message);
    if ((boundedTail || includeAssistantPhase) && marker.role === "assistant") {
      const phase = resolveSavedAssistantPhase(message);
      if (phase) {
        marker.phase = phase;
      }
    }
    return marker;
  };
  const prepareGroup = (index: number) => {
    const group = resolveChatHistoryMessageGroup(
      normalized,
      index,
      messageCost,
      messageSequences,
      maxCost,
    );
    if (!(group.cost - 1 > maxSingleMessageBytes)) {
      return group;
    }
    const original = normalized.slice(group.start, group.end);
    const clipGroup =
      group.cost > maxCost ||
      (boundedTail &&
        original.some((row) => byteCounter.messageBytes(row) > maxSingleMessageBytes));
    const messages = replaceOversizedChatHistoryMessages({
      byteCounter,
      buildPlaceholder: placeholder,
      messages: clipGroup
        ? [
            placeholder(
              original.find((message) => readChatHistoryMessageId(message) === messageId) ??
                normalized[group.end - 1],
            ),
          ]
        : original,
      maxSingleMessageBytes,
    }).messages;
    group.needsRegroup = messages !== original;
    group.messages = messages;
    group.start = 0;
    group.end = messages.length;
    return group;
  };
  const walk = (
    initialSource: ReturnType<typeof prepareGroup>,
    initialIndex: number,
    direction: -1 | 1,
  ) => {
    let source = initialSource;
    let index = initialIndex;
    return () => {
      if (index < source.start || index >= source.end) {
        const next = direction === -1 ? source.sourceStart - 1 : source.sourceEnd;
        if (next < 0 || next >= normalized.length) {
          return undefined;
        }
        source = prepareGroup(next);
        index = direction === -1 ? source.end - 1 : source.start;
      }
      const group = source.needsRegroup
        ? resolveChatHistoryMessageGroup(source.messages, index, messageCost, messageSequences)
        : source;
      index = direction === -1 ? group.start - 1 : group.end;
      return group;
    };
  };
  let older: unknown[] = [];
  const newer: unknown[] = [];
  let cost = 0;
  let byteLimited = false;
  const retainAnswer = (first: ReturnType<typeof prepareGroup>, next: ReturnType<typeof walk>) => {
    const answerId = readChatHistoryMessageId(normalized.findLast(isSavedChatAnswer));
    if (!answerId || older.some((row) => readChatHistoryMessageId(row) === answerId)) {
      return;
    }
    const reference = (row: unknown) => {
      const role = asOptionalRecord(row)?.role;
      if (role !== "user" && role !== "assistant") {
        return undefined;
      }
      const marker = placeholder(row);
      return readChatHistoryMessageId(marker) &&
        readChatHistoryMessageSeq(marker) &&
        asOptionalRecord(marker["__openclaw"])?.transcriptPosition
        ? marker
        : undefined;
    };
    const candidate = older.slice();
    let bytes = cost;
    let promptIndex = candidate.length;
    for (let group: typeof first | undefined = first; group; group = next()) {
      const row = group.messages[group.end - 1];
      const answer = readChatHistoryMessageId(row) === answerId;
      const marker = reference(row);
      if (marker && messageCost(marker) < group.cost) {
        candidate.push(marker);
        bytes += messageCost(marker);
      } else {
        for (let i = group.end; i > group.start;) {
          candidate.push(group.messages[--i]);
        }
        bytes += group.cost;
      }
      while (bytes > maxCost && promptIndex > 0) {
        const saved = resolveChatHistoryMessageGroup(
          candidate,
          promptIndex - 1,
          messageCost,
          messageSequences,
        );
        promptIndex = saved.start;
        const prompt = reference(candidate[promptIndex]);
        if (prompt && messageCost(prompt) < saved.cost) {
          candidate.splice(promptIndex, saved.end - saved.start, prompt);
          bytes += messageCost(prompt) - saved.cost;
        }
      }
      if (bytes > maxCost) {
        return;
      }
      if (answer) {
        older = candidate;
        cost = bytes;
        return;
      }
    }
  };
  const direction = messageId && historyPage.anchor?.direction;
  const index = direction
    ? direction === "newer"
      ? 0
      : normalized.length - 1
    : messageId
      ? normalized.findIndex((message) => readChatHistoryMessageId(message) === messageId)
      : normalized.length - 1;
  if (index >= 0 && index < normalized.length) {
    let source = prepareGroup(index);
    let anchorIndex = -1;
    if (messageId) {
      const anchorId = direction
        ? (readChatHistoryMessageId(
            direction === "newer" ? source.messages[source.start] : source.messages[source.end - 1],
          ) ?? messageId)
        : messageId;
      if (direction && anchorId === messageId) {
        const fallback = normalized.findIndex(
          (message) => readChatHistoryMessageId(message) === messageId,
        );
        if (fallback >= 0 && (fallback < source.sourceStart || fallback >= source.sourceEnd)) {
          source = prepareGroup(fallback);
        }
      }
      anchorIndex =
        !direction && source.messages === normalized
          ? index
          : source.messages.findIndex((message) => readChatHistoryMessageId(message) === anchorId);
    }
    const anchor =
      anchorIndex < 0
        ? undefined
        : !source.needsRegroup && anchorIndex >= source.start && anchorIndex < source.end
          ? source
          : resolveChatHistoryMessageGroup(
              source.messages,
              anchorIndex,
              messageCost,
              messageSequences,
            );
    if (messageId && !anchor) {
      byteLimited = true;
    } else if (anchor && !(anchor.cost <= maxCost)) {
      newer.push(source.messages[anchorIndex]);
      cost = messageCost(source.messages[anchorIndex]);
      byteLimited =
        source.sourceStart > 0 ||
        source.sourceEnd < normalized.length ||
        source.end - source.start > 1;
    } else {
      if (anchor) {
        for (let cursor = anchor.start; cursor < anchor.end; cursor++) {
          newer.push(source.messages[cursor]);
        }
        cost = anchor.cost;
      }
      const before = walk(source, anchor ? anchor.start - 1 : source.end - 1, -1);
      const after = anchor ? walk(source, anchor.end, 1) : undefined;
      const grow = (iterator: ReturnType<typeof walk>, target: unknown[], reverse: boolean) => {
        const group = iterator();
        if (!group) {
          return false;
        }
        if (!(cost + group.cost <= maxCost)) {
          byteLimited = true;
          if (boundedTail && !messageId && older.length) {
            retainAnswer(group, iterator);
          }
          return false;
        }
        for (let cursor = group.start; cursor < group.end; cursor++) {
          target.push(group.messages[reverse ? group.end - 1 - (cursor - group.start) : cursor]);
        }
        cost += group.cost;
        return true;
      };
      let canGrowOlder = true;
      let canGrowNewer = Boolean(after);
      while (canGrowOlder || canGrowNewer) {
        canGrowOlder &&= grow(before, older, true);
        canGrowNewer &&= Boolean(after && grow(after, newer, false));
      }
    }
  } else {
    byteLimited = normalized.length > 0;
  }
  const capped =
    older.length + newer.length === normalized.length &&
    older.every((message, i) => message === normalized[older.length - 1 - i]) &&
    newer.every((message, i) => message === normalized[older.length + i])
      ? normalized
      : older.toReversed().concat(newer);
  return { normalized, activity, cost, byteLimited, capped, responseHistoryBytes };
}

export function isChatHistoryResponsePageByteLimited(
  ...args: Parameters<typeof selectChatHistoryResponsePage>
): boolean {
  const { normalized, byteLimited, capped } = selectChatHistoryResponsePage(...args);
  if (!byteLimited) {
    return false;
  }
  const survivors = new Set(capped);
  return normalized.some((message) => !survivors.has(message));
}

export function prepareChatHistoryResponsePage(
  ...args: Parameters<typeof selectChatHistoryResponsePage>
): ChatHistoryResponsePage {
  const [historyPage] = args;
  const { normalized, activity, cost, byteLimited, capped, responseHistoryBytes } =
    selectChatHistoryResponsePage(...args);
  const pagination = historyPage.pagination;
  const cursors = resolveChatHistoryPageCursors(historyPage.anchor, capped, normalized);
  let candidateNextOffset: number | undefined;
  let hasMore: boolean | undefined;
  if (pagination !== undefined) {
    let oldestSeq: number | undefined;
    for (const message of capped) {
      oldestSeq = readPageMessageSequence(message, pagination.messageSequences);
      if (oldestSeq !== undefined) {
        break;
      }
    }
    candidateNextOffset =
      oldestSeq === undefined
        ? pagination.offset + pagination.rawPageMessages
        : Math.max(pagination.offset + 1, pagination.totalMessages - oldestSeq + 1);
    hasMore =
      candidateNextOffset < pagination.totalMessages &&
      (!historyPage.anchor || historyPage.anchor.hasOlder || byteLimited);
  } else if (
    historyPage.anchor?.direction === "older" &&
    historyPage.anchor.hasOlder &&
    !cursors.olderCursor
  ) {
    hasMore = true;
  }
  const survivors = new Set(capped);
  const omittedCount = normalized.reduce<number>(
    (count, message) => count + (survivors.has(message) ? 0 : 1),
    0,
  );
  const selectedActivity: NonNullable<ChatHistoryResponsePage["activity"]> = [];
  if (activity.size) {
    for (const message of capped) {
      const descriptor = activity.get(message);
      if (descriptor) {
        selectedActivity.push(descriptor);
      }
    }
  }
  return {
    messages: composeTranscriptDisplay(capped),
    ...(selectedActivity.length ? { activity: selectedActivity } : {}),
    messagesBytes:
      (capped.length ? 1 + cost : 2) +
      (selectedActivity.length ? CHAT_HISTORY_ACTIVITY_FRAMING_BYTES : 0),
    ...(omittedCount > 0
      ? {
          omission: {
            omittedCount,
            ...(byteLimited ? { byteLimited: true as const } : {}),
          },
        }
      : {}),
    responseHistoryBytes,
    ...cursors,
    ...(hasMore && candidateNextOffset !== undefined ? { nextOffset: candidateNextOffset } : {}),
    ...(hasMore !== undefined ? { hasMore } : {}),
    ...(pagination !== undefined ? { totalMessages: pagination.totalMessages } : {}),
  };
}

export function encodeChatHistoryResponsePage(
  page: ChatHistoryPage,
  params: ChatHistoryPageParams,
): ChatHistoryPage {
  if (!params.encodeResponse) {
    return page;
  }
  if (
    params.deferChannelUserDisplay &&
    page.messages.some((value) => {
      const message = asOptionalRecord(value);
      const transport = asOptionalRecord(asOptionalRecord(message?.["__openclaw"])?.transport);
      return (
        message?.role === "user" &&
        typeof transport?.channel === "string" &&
        typeof transport.accountId === "string" &&
        isNormalizedMessageChannel(transport.channel)
      );
    })
  ) {
    return page;
  }
  const serialized = new Map<unknown, string | undefined>();
  const serialize = (value: unknown) => {
    if (!serialized.has(value)) {
      serialized.set(value, JSON.stringify(value));
    }
    return serialized.get(value);
  };
  const response = prepareChatHistoryResponsePage(page, params, undefined, (value) => {
    try {
      return Buffer.byteLength(serialize(value) ?? String(value), "utf8");
    } catch {
      return Buffer.byteLength(String(value), "utf8");
    }
  });
  const encoder = new TextEncoder();
  let modelRangeCount = 0;
  const encodeArray = (values: unknown[], modelRanges?: number[]) => {
    const parts = values.map((value) => serialize(value) ?? "null");
    const bytes = new Uint8Array(
      2 +
        Math.max(0, parts.length - 1) +
        parts.reduce((size, part) => size + Buffer.byteLength(part), 0),
    );
    bytes[0] = 0x5b;
    let offset = 1;
    for (const [index, part] of parts.entries()) {
      if (index > 0) {
        bytes[offset++] = 0x2c;
      }
      const start = offset;
      offset += encoder.encodeInto(part, bytes.subarray(offset)).written;
      const row = modelRanges && asOptionalRecord(values[index]);
      if (
        modelRanges &&
        row?.role === "assistant" &&
        (row.provider != null || row.model != null) &&
        !isTranscriptOnlyOpenClawAssistantModel(row.provider, row.model)
      ) {
        modelRanges[modelRangeCount++] = start;
        modelRanges[modelRangeCount++] = offset;
      }
    }
    bytes[offset] = 0x5d;
    return bytes;
  };
  const ranges: number[] = [];
  ranges.length = response.messages.length * 2;
  const messages = encodeArray(response.messages, ranges);
  ranges.length = modelRangeCount;
  const activity = response.activity ? encodeArray(response.activity) : undefined;
  return {
    ...page,
    messages: [],
    activity: undefined,
    pagination: undefined,
    anchor: undefined,
    encodedMessagesDeflate:
      params.deflateResponse && messages.byteLength >= 4 * 1024
        ? new Uint8Array(
            deflateRawSync(messages, { level: 1, finishFlush: zlibConstants.Z_SYNC_FLUSH }),
          )
        : undefined,
    messageModelIndex: {
      byteLength: messages.byteLength,
      rowCount: response.messages.length,
      ranges,
    },
    encodedResponse: {
      ...response,
      messages,
      activity,
    },
  };
}
