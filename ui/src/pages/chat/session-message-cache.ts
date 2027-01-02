import {
  createSessionProjection,
  readSessionMessageSequence,
  reduceSessionProjection,
} from "@openclaw/gateway-client/browser";
import type { MessageReactionSummary, ProgressCard } from "@openclaw/gateway-protocol";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { createSignal } from "solid-js";
import { removePrivateCommandDisplay } from "../../../../src/shared/private-command-display.js";
import type { GatewaySessionRow, ModelCatalogEntry } from "../../api/types.ts";
import type { ChatFastModePresentation } from "../../lib/chat/model-select-state.ts";
import { hasPrivateChatDisplay } from "../../lib/chat/private-command-display.ts";
import {
  chatDisplaySourceKey,
  chatRowDisplaySchema,
  boundChatThumbnails,
  CHAT_ROW_DISPLAY_WINDOW,
  projectChatRowDisplay,
  MAX_CHAT_THUMBNAILS,
  MAX_CHAT_THUMBNAIL_BYTES,
  type ChatDisplayFacts,
  type ChatRowDisplayFacts,
} from "../../lib/chat/row-display-facts.ts";
import { parseSnapshot } from "../../lib/snapshot-json.ts";
import type {
  ChatHeaderSharingSnapshot,
  ChatHeaderViewersSnapshot,
} from "./chat-header-viewers-snapshot.ts";
import type { ChatHistoryCursor, ChatHistoryPagination } from "./chat-history-pagination.ts";
import {
  boundedHistoryRow,
  chatHistoryTrimOrder,
  isMetadataOnlySnapshot,
  nativeHistoryMessagePosition,
  pendingTailEntry,
  sameChatHistoryPagination,
  snapshotHistoryRow,
  trimmedChatHistoryPagination,
} from "./chat-history-pagination.ts";
import type { ChatSessionStateSnapshot } from "./chat-session-state-snapshot.ts";
import { persistedMessageEntryId } from "./chat-thread-item-identity.ts";
import type { ChatHistoryState, ChatTranscriptMetadata } from "./chat-transcript-metadata.ts";
import { createTranscriptMemo } from "./components/chat-transcript-memo.ts";
import { readChatSessionProjectionScope, reduceChatSessionProjection } from "./history-merge.ts";
import {
  getSessionCacheValue,
  MAX_CACHED_CHAT_SNAPSHOT_WEIGHT,
  MAX_CACHED_CHAT_WEIGHT,
  setSessionCacheValue,
} from "./session-cache.ts";
import type { ChatDetailsSnapshot } from "./session-details-snapshot-schema.ts";
import type { SessionSnapshotInvalidationReason } from "./session-snapshot-invalidation-events.ts";
import { resolveChatSnapshotKey } from "./session-snapshot-key.ts";

export { resolveChatSnapshotKey } from "./session-snapshot-key.ts";

const cachedMessageWeights = new WeakMap<object, number>();
const appendedEventClaims = new WeakMap<ChatMessageCache, WeakSet<object>>();

const transcriptMetadata = new WeakMap<GatewaySessionRow, ChatTranscriptMetadata>();
const avatarMaps = new WeakMap<Record<string, string | null>, ReadonlyMap<string, string | null>>();

export function projectChatAvatarSources(sources: Record<string, string | null> | undefined) {
  if (!sources) {
    return undefined;
  }
  let avatars = avatarMaps.get(sources);
  if (!avatars) {
    avatars = new Map(Object.entries(sources));
    avatarMaps.set(sources, avatars);
  }
  return avatars;
}

export function projectChatTranscriptMetadata(row: GatewaySessionRow): ChatTranscriptMetadata {
  const existing = transcriptMetadata.get(row);
  if (existing) {
    return existing;
  }
  const metadata = {
    key: row.key,
    kind: row.kind,
    label: row.label,
    displayName: row.displayName,
    derivedTitle: row.derivedTitle,
    classification: row.classification,
    participants: row.participants,
    expandedParticipants: row.expandedParticipants,
    owner: row.owner,
    lastRunId: row.lastRunId,
    status: row.status,
    runtimeMs: row.runtimeMs,
    abortedLastRun: row.abortedLastRun,
    contextTokens: row.contextTokens,
    sessionId: row.sessionId,
    forkSource: row.forkSource,
    archived: row.archived,
    archivedAt: row.archivedAt,
    archivedBy: row.archivedBy,
    archiveReason: row.archiveReason,
  };
  transcriptMetadata.set(row, metadata);
  return metadata;
}

export type ChatComposerSnapshot = Pick<
  ModelCatalogEntry,
  "id" | "provider" | "name" | "reasoning"
> &
  Pick<
    GatewaySessionRow,
    | "thinkingLevel"
    | "effectiveThinkingLevel"
    | "thinkingLevels"
    | "thinkingDefault"
    | "permissionMode"
  > & {
    contextWindowDisplay?: Pick<
      GatewaySessionRow,
      "contextWindow" | "contextWindowDefault" | "contextWindows"
    >;
    defaultPermissionMode?: GatewaySessionRow["permissionMode"];
    speed?: ChatFastModePresentation;
  };

export type ChatSessionSnapshot = {
  sessionState?: ChatSessionStateSnapshot;
  headerViewers?: ChatHeaderViewersSnapshot;
  headerSharing?: ChatHeaderSharingSnapshot | null;
  details?: ChatDetailsSnapshot;
  rowDisplay?: Record<string, ChatRowDisplayFacts>;
  avatarSources?: Record<string, string | null>;
  composer?: ChatComposerSnapshot | null;
  board?: { snapshot: unknown; receivedAtMs: number } | null;
  widgetHeights?: Record<string, number>;
  transcriptMetadata?: ChatTranscriptMetadata;
  messageReactions?: Record<string, MessageReactionSummary[]>;
  progressCard?: ProgressCard | null;
  deltaCursor?: string;
  historyState?: ChatHistoryState;
  displayedLeafEntryId?: string | null;
  messages: unknown[];
  pagination: ChatHistoryPagination;
  sessionId: string | null;
};

export function cacheChatAvatarSource(
  cache: ChatMessageCache,
  host: ChatMessageCacheHost,
  target: ChatMessageCacheTarget,
  agentId: string,
  source: string | null,
): void {
  const snapshot = readChatSessionSnapshot(cache, host, target);
  if (!snapshot || agentId.length > 256 || (source && !chatDisplaySourceKey(source))) {
    return;
  }
  if (snapshot.avatarSources?.[agentId] === source) {
    return;
  }
  const sources = new Map(Object.entries(snapshot.avatarSources ?? {}));
  sources.delete(agentId);
  sources.set(agentId, source);
  if (sources.size > 24) {
    sources.delete(sources.keys().next().value!);
  }
  cacheChatSessionSnapshot(cache, host, target, {
    ...snapshot,
    avatarSources: Object.fromEntries(sources),
  });
}

export function createChatDisplayFacts(
  cache: ChatMessageCache,
  host: ChatMessageCacheHost,
  target: ChatMessageCacheTarget,
): ChatDisplayFacts {
  const key = resolveChatSnapshotKey(host, target);
  let sessionId = cache.get(key)?.snapshot.sessionId;
  const current = () => {
    const snapshot = cache.get(key)?.snapshot;
    if (sessionId === undefined && snapshot) {
      sessionId = snapshot.sessionId;
    }
    return resolveChatSnapshotKey(host, target) === key && snapshot?.sessionId === sessionId
      ? snapshot
      : undefined;
  };
  return {
    forRow(messageId) {
      if (!messageId) {
        return undefined;
      }
      return {
        read: () => {
          const snapshot = current();
          return (
            snapshot && {
              scope: JSON.stringify([key, snapshot.sessionId, messageId]),
              facts: snapshot.rowDisplay?.[messageId],
            }
          );
        },
        write(update) {
          const snapshot = current();
          if (!snapshot) {
            return;
          }
          const previous = snapshot.rowDisplay?.[messageId];
          const row = parseSnapshot(chatRowDisplaySchema, { ...previous, ...update });
          if (!row) {
            return;
          }
          if (
            row.recoveredMessage &&
            new TextEncoder().encode(JSON.stringify(row.recoveredMessage)).byteLength > 64 * 1024
          ) {
            delete row.recoveredMessage;
          }
          const { recoveredMessage: _recoveredMessage, ...display } = row;
          if (JSON.stringify(display).length > 8192) {
            return;
          }
          cacheChatSessionSnapshot(cache, host, target, {
            ...snapshot,
            rowDisplay: { ...snapshot.rowDisplay, [messageId]: row },
          });
        },
      };
    },
  };
}

export type ChatWidgetLayout = {
  read: (key: string) => number | undefined;
  readRows: () => Readonly<Record<string, number>> | undefined;
  write: (key: string, size: number | null, row?: string, settled?: boolean) => number | undefined;
  writeRows: (heights: Record<string, number>) => void;
  invalidateRow: (rowKey: string | undefined) => void;
};

function captureWidgetLayoutReservation(snapshot: ChatSessionSnapshot | undefined) {
  return snapshot && { sessionId: snapshot.sessionId, widgetHeights: snapshot.widgetHeights };
}

export function createChatWidgetLayout() {
  const layouts = createTranscriptMemo<ChatWidgetLayout>();
  return (
    cache: ChatMessageCache,
    host: ChatMessageCacheHost & { currentSessionId?: string | null },
    target: ChatMessageCacheTarget,
  ): ChatWidgetLayout =>
    layouts(cache, [resolveChatSnapshotKey(host, target), host.currentSessionId], () => {
      const [rowRevision, setRowRevision] = createSignal(0);
      const cacheKey = resolveChatSnapshotKey(host, target);
      let admitted = captureWidgetLayoutReservation(cache.get(cacheKey)?.snapshot);
      const current = () => {
        const snapshot =
          resolveChatSnapshotKey(host, target) === cacheKey
            ? cache.get(cacheKey)?.snapshot
            : undefined;
        admitted ??= captureWidgetLayoutReservation(snapshot);
        return snapshot?.sessionId === admitted?.sessionId ? snapshot : undefined;
      };
      const writeHeights = (heights: Record<string, number>) => {
        const snapshot = current();
        if (
          !snapshot ||
          Object.entries(heights).every(([key, size]) => snapshot.widgetHeights?.[key] === size)
        ) {
          return;
        }
        const widgetHeights = Object.fromEntries(
          [
            ...Object.entries(snapshot.widgetHeights ?? {}).filter(([key]) => !(key in heights)),
            ...Object.entries(heights),
          ].slice(-100),
        );
        cacheChatSessionSnapshot(cache, host, target, { ...snapshot, widgetHeights });
      };
      const invalidateRow = (rowKey: string | undefined, widgetKey?: string) => {
        const snapshot = current();
        if (!snapshot || (!rowKey && !widgetKey)) {
          return;
        }
        const retain = ([key]: [string, number]) =>
          key !== widgetKey &&
          !(key.startsWith("row:v1:") && key.endsWith(`:${JSON.stringify(rowKey)}`));
        if (!widgetKey && Object.entries(admitted?.widgetHeights ?? {}).every(retain)) {
          return;
        }
        const prune = (heights: typeof snapshot.widgetHeights) =>
          Object.fromEntries(Object.entries(heights ?? {}).filter(retain));
        admitted = { sessionId: snapshot.sessionId, widgetHeights: prune(admitted?.widgetHeights) };
        const widgetHeights = widgetKey ? prune(snapshot.widgetHeights) : snapshot.widgetHeights;
        cacheChatSessionSnapshot(cache, host, target, { ...snapshot, widgetHeights });
        setRowRevision((revision) => revision + 1);
      };
      return {
        read: (key) => {
          rowRevision();
          const snapshot = current();
          const heights = (key.startsWith("row:v1:") ? admitted : snapshot)?.widgetHeights;
          return snapshot && (heights?.[key] ?? admitted?.widgetHeights?.[key]);
        },
        readRows: () => {
          rowRevision();
          return current() ? admitted?.widgetHeights : undefined;
        },
        write: (key, measuredHeight, rowKey, settled = false) => {
          const snapshot = current();
          if (measuredHeight === null) {
            invalidateRow(rowKey, key);
            return undefined;
          }
          const row = key.startsWith("row:v1:");
          const floor = row || (rowKey && !settled) ? admitted?.widgetHeights?.[key] : 0;
          const height = Math.max(measuredHeight, floor ?? 0);
          if (!snapshot || !Number.isFinite(height) || height < (row ? 1 : 48) || height > 8000) {
            return undefined;
          }
          writeHeights({ [key]: height });
          if (settled) {
            invalidateRow(rowKey);
            if (admitted?.widgetHeights?.[key] !== undefined) {
              admitted.widgetHeights[key] = height;
            }
          }
          return height;
        },
        writeRows: writeHeights,
        invalidateRow,
      };
    });
}

type CachedChatSessionSnapshot = {
  snapshot: ChatSessionSnapshot;
  messageItemsWeight: number;
  weight: number;
};

export type ChatMessageCache = Map<string, CachedChatSessionSnapshot>;

export function retireCachedPrivateDisplay(cache: ChatMessageCache | undefined): void {
  for (const [key, cached] of cache ?? []) {
    if (cached.snapshot.messages.some((message) => hasPrivateChatDisplay(message))) {
      cache?.delete(key);
    }
  }
}

export type SettleSnapshot = (saved?: ChatSessionSnapshot) => void;

export type ChatCacheObserver = {
  delete: (sessionKey: string, reason?: SessionSnapshotInvalidationReason) => void | Promise<void>;
  write: (key: string, page: ChatSessionSnapshot, weight: number, settle?: SettleSnapshot) => void;
};

const chatCacheObservers = new WeakMap<ChatMessageCache, ChatCacheObserver>();

type ChatMessageCacheHost = Parameters<typeof resolveChatSnapshotKey>[0];
type ChatMessageCacheTarget = Parameters<typeof resolveChatSnapshotKey>[1];

export type ChatHistoryCursorHost = ChatMessageCacheHost & {
  sessionKey: string;
  currentSessionId?: string | null;
  chatHistoryCursor?: ChatHistoryCursor;
};

export function readChatHistoryCursor(state: ChatHistoryCursorHost): string | undefined {
  const receipt = state.chatHistoryCursor;
  if (
    receipt?.snapshotKey === resolveChatSnapshotKey(state, { sessionKey: state.sessionKey }) &&
    receipt.sessionId === (state.currentSessionId ?? null)
  ) {
    return receipt.cursor;
  }
  delete state.chatHistoryCursor;
  return undefined;
}

export function readChatHistoryState(
  state: ChatHistoryCursorHost & { chatMessagesBySession?: ChatMessageCache },
  cursor: string | undefined,
): ChatHistoryState | undefined {
  if (cursor === undefined || !state.currentSessionId || !state.chatMessagesBySession) {
    return undefined;
  }
  const snapshot = readChatSessionSnapshot(state.chatMessagesBySession, state, {
    sessionKey: state.sessionKey,
  });
  return snapshot?.sessionId === state.currentSessionId && snapshot.deltaCursor === cursor
    ? snapshot.historyState
    : undefined;
}

export function setChatHistoryCursor(
  state: ChatHistoryCursorHost,
  cursor: string | undefined,
): void {
  state.chatHistoryCursor =
    cursor === undefined
      ? undefined
      : {
          cursor,
          snapshotKey: resolveChatSnapshotKey(state, { sessionKey: state.sessionKey }),
          sessionId: state.currentSessionId ?? null,
        };
}

export function observeChatCache(cache: ChatMessageCache, observer: ChatCacheObserver): void {
  chatCacheObservers.set(cache, observer);
}

function deleteChatSnapshot(
  cache: ChatMessageCache,
  cacheKey: string,
  reason?: SessionSnapshotInvalidationReason,
): void {
  cache.delete(cacheKey);
  void chatCacheObservers.get(cache)?.delete(cacheKey, reason);
}

export function applyChatCacheSnapshot(
  state: ChatHistoryCursorHost & {
    chatDisplayedLeafEntryId?: string | null;
    chatHistoryPagination: ChatHistoryPagination;
    chatMessages: unknown[];
    currentSessionId?: string | null;
  },
  snapshot: ChatSessionSnapshot,
): void {
  reduceChatSessionProjection(
    state,
    { type: "snapshotLoaded", messages: snapshot.messages },
    {
      scope: readChatSessionProjectionScope(state, {
        sessionId: snapshot.sessionId,
        ...(Object.hasOwn(snapshot, "displayedLeafEntryId")
          ? { activeLeafEntryId: snapshot.displayedLeafEntryId }
          : {}),
      }),
    },
  );
  state.chatHistoryPagination = snapshot.pagination;
  state.currentSessionId = snapshot.sessionId;
  state.chatDisplayedLeafEntryId = snapshot.displayedLeafEntryId;
  setChatHistoryCursor(state, snapshot.deltaCursor);
}

export function appendChatMessageToCache(
  cache: ChatMessageCache,
  host: ChatMessageCacheHost,
  target: ChatMessageCacheTarget,
  incomingMessage: unknown,
  eventClaim?: object,
): void {
  const cacheKey = resolveChatSnapshotKey(host, target);
  const existing = getSessionCacheValue(cache, cacheKey);
  if (!existing) {
    return;
  }
  if (eventClaim) {
    let claims = appendedEventClaims.get(cache);
    if (!claims) {
      claims = new WeakSet();
      appendedEventClaims.set(cache, claims);
    }
    if (claims.has(eventClaim)) {
      return;
    }
    claims.add(eventClaim);
  }
  const message = removePrivateCommandDisplay(incomingMessage);
  const messageWeight = serializedArrayItemWeight(message);
  if (messageWeight === null) {
    deleteChatSnapshot(cache, cacheKey, "cache-eviction");
    return;
  }
  const messages = eventClaim
    ? reduceSessionProjection(createSessionProjection({}, existing.snapshot.messages), {
        type: "messagePersisted",
        message,
        envelope: eventClaim,
      }).messages.slice()
    : [...existing.snapshot.messages, message];
  const snapshot = {
    ...existing.snapshot,
    messages,
  };
  if (eventClaim) {
    cacheChatSessionSnapshot(cache, host, target, snapshot);
    return;
  }
  const weight = existing.weight + messageWeight + (existing.snapshot.messages.length > 0 ? 1 : 0);
  if (weight > MAX_CACHED_CHAT_SNAPSHOT_WEIGHT) {
    cacheChatSessionSnapshot(cache, host, target, snapshot);
    return;
  }
  setSessionCacheValue(cache, cacheKey, {
    snapshot,
    messageItemsWeight: existing.messageItemsWeight + messageWeight,
    weight,
  });
  trimChatSessionSnapshotCache(cache, cacheKey);
}

export function readChatMessagesFromCache(
  cache: ChatMessageCache,
  host: ChatMessageCacheHost,
  target: ChatMessageCacheTarget,
): unknown[] {
  return readChatSessionSnapshot(cache, host, target)?.messages ?? [];
}

export function clearChatMessagesFromCache(
  cache: ChatMessageCache,
  host: ChatMessageCacheHost,
  target: ChatMessageCacheTarget,
  reason?: SessionSnapshotInvalidationReason,
): void {
  deleteChatSnapshot(cache, resolveChatSnapshotKey(host, target), reason);
}

export function savedEntry(row: unknown) {
  const messageId = persistedMessageEntryId(row);
  const at = nativeHistoryMessagePosition(row);
  const seq = readSessionMessageSequence(row);
  if (!messageId || !at || !seq) {
    return undefined;
  }
  const key = JSON.stringify([messageId, seq, at.source, at.rawSeq, asNullableRecord(row)?.role]);
  return { messageId, seq, key, source: at.source };
}

export const savedEntryParts = (rows: unknown[], key: string) =>
  rows.filter((part) => savedEntry(part)?.key === key);

export function replaceSavedParts(rows: unknown[], displayed: unknown[], saved: unknown[]) {
  const first = rows.indexOf(displayed[0]);
  if (displayed.length === 1) {
    return rows.toSpliced(first, 1, ...saved);
  }
  const replaced = new Set(displayed);
  return rows.filter((part) => !replaced.has(part)).toSpliced(first, 0, ...saved);
}

export function keepFull(rows: unknown[], held: unknown[]) {
  let result = rows;
  for (const row of rows) {
    const entry = pendingTailEntry(row) && savedEntry(row);
    if (!entry || !result.includes(row)) {
      continue;
    }
    const saved = savedEntryParts(held, entry.key);
    if (saved.length && saved.every((m) => boundedHistoryRow(m) === m)) {
      result = replaceSavedParts(result, savedEntryParts(result, entry.key), saved);
    }
  }
  return result;
}

export function cacheChatSessionSnapshot(
  cache: ChatMessageCache,
  host: ChatMessageCacheHost,
  target: ChatMessageCacheTarget,
  incomingSnapshot: ChatSessionSnapshot,
  continuedFrom?: ChatHistoryPagination,
): void {
  const sanitized = incomingSnapshot.messages.map(removePrivateCommandDisplay);
  const incoming = sanitized.some((message, index) => message !== incomingSnapshot.messages[index])
    ? { ...incomingSnapshot, messages: sanitized }
    : incomingSnapshot;
  const cacheKey = resolveChatSnapshotKey(host, target);
  const existing = getSessionCacheValue(cache, cacheKey);
  const retained =
    existing?.snapshot.sessionId === incoming.sessionId ? existing.snapshot : undefined;
  if (incoming.messages.some(pendingTailEntry)) {
    const saveRows = (page: ChatSessionSnapshot, rows: unknown[]) => {
      const { deltaCursor: _cursor, historyState: _history, ...partial } = page;
      const messages = rows.map(snapshotHistoryRow);
      cacheChatSessionSnapshot(cache, host, target, { ...partial, messages });
    };
    const readable = !incoming.messages.every(pendingTailEntry);
    if (existing && !retained && !readable) {
      deleteChatSnapshot(cache, cacheKey, "cache-eviction");
    } else if (retained?.messages.length) {
      if (!retained.deltaCursor) {
        const rows = retained.messages.map(boundedHistoryRow);
        if (readable && continuedFrom === retained.pagination && rows.some(pendingTailEntry)) {
          return saveRows(incoming, keepFull(incoming.messages, retained.messages));
        }
        const messages = keepFull(rows, incoming.messages);
        if (messages.some((row, index) => row !== rows[index])) {
          saveRows(retained, messages);
        }
      }
    } else {
      if (existing && !retained) {
        cache.delete(cacheKey);
      }
      const pending = boundChatSessionSnapshot(incoming);
      if (pending) {
        const observer = chatCacheObservers.get(cache);
        const settle = (saved?: ChatSessionSnapshot) => {
          const cached = cache.get(cacheKey);
          const current = cached?.snapshot;
          const metadata = current && isMetadataOnlySnapshot(current);
          if (
            (!metadata && current !== retained) ||
            resolveChatSnapshotKey(host, target) !== cacheKey
          ) {
            return;
          }
          const page = saved ?? incoming;
          const updated = metadata
            ? {
                ...page,
                board: current.board === undefined ? page.board : current.board,
                composer: current.composer === undefined ? page.composer : current.composer,
              }
            : page;
          if (!saved && readable) {
            saveRows(updated, updated.messages);
          } else if (saved && metadata) {
            cacheChatSessionSnapshot(cache, host, target, updated);
          } else if (metadata && cached) {
            observer?.write(cacheKey, current, cached.weight);
          }
        };
        if (!observer) {
          return settle();
        }
        observer.write(cacheKey, pending.snapshot, pending.weight, settle);
      }
    }
    return;
  }
  const snapshot = existing
    ? {
        ...incoming,
        sessionState: incoming.sessionState ?? retained?.sessionState,
        details: incoming.details ?? retained?.details,
        headerViewers: incoming.headerViewers ?? retained?.headerViewers,
        headerSharing:
          incoming.headerSharing === undefined ? retained?.headerSharing : incoming.headerSharing,
        rowDisplay: incoming.rowDisplay ?? retained?.rowDisplay,
        avatarSources: incoming.avatarSources ?? retained?.avatarSources,
        messageReactions: incoming.messageReactions ?? retained?.messageReactions,
        widgetHeights: incoming.widgetHeights ?? retained?.widgetHeights,
        progressCard:
          incoming.progressCard === undefined ? retained?.progressCard : incoming.progressCard,
        composer: incoming.composer === undefined ? retained?.composer : incoming.composer,
        board: incoming.board === undefined ? existing.snapshot.board : incoming.board,
      }
    : incoming;
  const previousState = existing?.snapshot.sessionState;
  const sessionState = snapshot.sessionState;
  if (
    existing?.snapshot.messages === snapshot.messages &&
    existing.snapshot.deltaCursor === snapshot.deltaCursor &&
    existing.snapshot.historyState === snapshot.historyState &&
    existing.snapshot.sessionId === snapshot.sessionId &&
    existing.snapshot.displayedLeafEntryId === snapshot.displayedLeafEntryId &&
    existing.snapshot.transcriptMetadata === snapshot.transcriptMetadata &&
    existing.snapshot.messageReactions === snapshot.messageReactions &&
    existing.snapshot.progressCard === snapshot.progressCard &&
    existing.snapshot.widgetHeights === snapshot.widgetHeights &&
    existing.snapshot.board === snapshot.board &&
    existing.snapshot.composer === snapshot.composer &&
    (previousState === sessionState ||
      (previousState?.chrome === sessionState?.chrome &&
        JSON.stringify(previousState?.contextUsage) ===
          JSON.stringify(sessionState?.contextUsage) &&
        previousState?.archived === sessionState?.archived &&
        previousState?.visibility === sessionState?.visibility &&
        previousState?.sharingRole === sessionState?.sharingRole &&
        previousState?.unarchiveAllowed === sessionState?.unarchiveAllowed &&
        previousState?.parentSession === sessionState?.parentSession)) &&
    existing.snapshot.headerViewers === snapshot.headerViewers &&
    existing.snapshot.headerSharing === snapshot.headerSharing &&
    existing.snapshot.details === snapshot.details &&
    existing.snapshot.rowDisplay === snapshot.rowDisplay &&
    existing.snapshot.avatarSources === snapshot.avatarSources &&
    sameChatHistoryPagination(existing.snapshot.pagination, snapshot.pagination)
  ) {
    return;
  }
  if (
    snapshot.messages.length === 0 &&
    snapshot.sessionId === null &&
    snapshot.board === undefined &&
    snapshot.composer === undefined &&
    !snapshot.pagination.hasMore &&
    (snapshot.pagination.totalMessages ?? 0) === 0 &&
    snapshot.pagination.completeSnapshot !== true
  ) {
    deleteChatSnapshot(cache, cacheKey, "cache-eviction");
    return;
  }
  const rowDisplay = projectChatRowDisplay(snapshot);
  const bounded = boundChatSessionSnapshot(
    rowDisplay === snapshot.rowDisplay ? snapshot : { ...snapshot, rowDisplay },
    existing,
  );
  if (!bounded) {
    deleteChatSnapshot(cache, cacheKey, "cache-eviction");
    return;
  }
  setSessionCacheValue(cache, cacheKey, bounded);
  trimChatSessionSnapshotCache(cache, cacheKey);
}

export function readChatSessionSnapshot(
  cache: ChatMessageCache,
  host: ChatMessageCacheHost,
  target: ChatMessageCacheTarget,
): ChatSessionSnapshot | null {
  return getSessionCacheValue(cache, resolveChatSnapshotKey(host, target))?.snapshot ?? null;
}

function boundChatSessionSnapshot(
  incoming: ChatSessionSnapshot,
  existing?: CachedChatSessionSnapshot,
): CachedChatSessionSnapshot | null {
  let snapshot = incoming;
  const retained = existing?.snapshot.messages === snapshot.messages ? existing : undefined;
  let retainedMessageWeight = retained?.messageItemsWeight ?? 0;
  let messageWeights: number[] | undefined;
  if (!retained) {
    messageWeights = [];
    for (const message of snapshot.messages) {
      const weight = serializedArrayItemWeight(message);
      if (weight === null) {
        return null;
      }
      messageWeights.push(weight);
      retainedMessageWeight += weight;
    }
  }
  const trimmedPagination = trimmedChatHistoryPagination(snapshot.pagination);
  const lastSharedTrim = snapshot.messages.length - CHAT_ROW_DISPLAY_WINDOW;
  let sharedEnvelope: ReturnType<typeof measureChatSnapshotEnvelope> | undefined;
  for (let start = 0; ;) {
    if (start > 0 && start === snapshot.messages.length) {
      return null;
    }
    const pagination = start === 0 ? snapshot.pagination : trimmedPagination;
    const shared = start > 0 && start <= lastSharedTrim;
    const envelope =
      (shared && sharedEnvelope) || measureChatSnapshotEnvelope(snapshot, start, pagination);
    if (shared) {
      sharedEnvelope = envelope;
    }
    const { rowDisplay } = envelope;
    const weight =
      envelope.weight === null
        ? null
        : envelope.weight +
          retainedMessageWeight +
          Math.max(0, snapshot.messages.length - start - 1);
    if (weight !== null && weight <= MAX_CACHED_CHAT_SNAPSHOT_WEIGHT) {
      return {
        snapshot:
          start === 0 && rowDisplay === snapshot.rowDisplay
            ? snapshot
            : {
                ...snapshot,
                rowDisplay,
                ...(start > 0
                  ? { messages: snapshot.messages.slice(start), pagination: { ...pagination } }
                  : {}),
              },
        messageItemsWeight: retainedMessageWeight,
        weight,
      };
    }
    if (start >= snapshot.messages.length) {
      return null;
    }
    if (start === 0) {
      const order = chatHistoryTrimOrder(snapshot.messages);
      if (order) {
        snapshot = { ...incoming, messages: Array.from(order, (i) => incoming.messages[i]) };
        const weights = messageWeights;
        if (weights) {
          messageWeights = Array.from(order, (index) => weights[index]!);
        }
      }
    }
    const boundarySeq = readSessionMessageSequence(snapshot.messages[start]);
    do {
      const droppedWeight =
        messageWeights?.[start] ?? serializedArrayItemWeight(snapshot.messages[start]);
      if (droppedWeight === null) {
        return null;
      }
      retainedMessageWeight -= droppedWeight;
      start += 1;
      if (boundarySeq === null) {
        break;
      }
    } while (
      start < snapshot.messages.length &&
      readSessionMessageSequence(snapshot.messages[start]) === boundarySeq
    );
  }
}

function measureChatSnapshotEnvelope(
  snapshot: ChatSessionSnapshot,
  start: number,
  pagination: ChatHistoryPagination,
) {
  const rowDisplay = projectChatRowDisplay(snapshot, start);
  try {
    const envelope = { ...snapshot, messages: [], rowDisplay, pagination };
    return { rowDisplay, weight: JSON.stringify(envelope)?.length ?? 0 };
  } catch {
    return { rowDisplay, weight: null };
  }
}

function serializedArrayItemWeight(value: unknown): number | null {
  if (value && typeof value === "object") {
    const cached = cachedMessageWeights.get(value);
    if (cached !== undefined) {
      return cached;
    }
  }
  try {
    const serialized = JSON.stringify([value]);
    const weight = serialized ? Math.max(0, serialized.length - 2) : 0;
    if (value && typeof value === "object") {
      cachedMessageWeights.set(value, weight);
    }
    return weight;
  } catch {
    return null;
  }
}

function trimChatSessionSnapshotCache(cache: ChatMessageCache, updatedKey: string): void {
  let weight = 0;
  for (const cached of cache.values()) {
    weight += cached.weight;
  }
  while (weight > MAX_CACHED_CHAT_WEIGHT) {
    const oldestKey = cache.keys().next().value;
    if (typeof oldestKey !== "string") {
      break;
    }
    weight -= cache.get(oldestKey)?.weight ?? 0;
    cache.delete(oldestKey);
  }
  if (cache.get(updatedKey)?.snapshot.rowDisplay) {
    trimChatThumbnails(cache, updatedKey);
  }
  const current = cache.get(updatedKey);
  if (current) {
    chatCacheObservers.get(cache)?.write(updatedKey, current.snapshot, current.weight);
  }
}

function trimChatThumbnails(cache: ChatMessageCache, updatedKey: string): void {
  const budget = { count: MAX_CHAT_THUMBNAILS, bytes: MAX_CHAT_THUMBNAIL_BYTES };
  for (const [key, cached] of [...cache].toReversed()) {
    const snapshot = boundChatThumbnails(cached.snapshot, budget);
    if (snapshot !== cached.snapshot) {
      const bounded = boundChatSessionSnapshot(snapshot, cached);
      if (bounded) {
        cache.set(key, bounded);
        if (key !== updatedKey) {
          chatCacheObservers.get(cache)?.write(key, bounded.snapshot, bounded.weight);
        }
      }
    }
  }
}
