import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import { nativeHistoryMessageSourceIdentity } from "../../lib/chat/history-message-identity.ts";
import { visibleChatHistoryMessages } from "../../lib/chat/message-visibility.ts";
import { mergeHistoryTail } from "./chat-history-held-gap.ts";
import { requestSharedHistory } from "./chat-history-request.ts";
import {
  type ChatHistoryDeltaResult,
  type ChatHistoryResetResult,
  isHistoryCursor,
  resolveChatHistoryPagination,
  historySessionId,
} from "./chat-history-snapshot.ts";
import { sessionActivityAt, type ChatHistoryState } from "./chat-transcript-metadata.ts";
import {
  appendChatMessageToCache,
  cacheChatSessionSnapshot,
  projectChatTranscriptMetadata,
  readChatSessionSnapshot,
  readChatSnapshotCursor,
  reconcileCachedReply,
  type ChatMessageCache,
  type ChatSessionSnapshot,
} from "./session-message-cache.ts";
import type { SessionSnapshotStore } from "./session-snapshot-store.ts";

type ChatSessionSnapshotRequestResult =
  | { kind: "snapshot"; snapshot: ChatSessionSnapshot; windowReset?: boolean }
  | (ChatHistoryDeltaResult & { sessionInfo: GatewaySessionRow })
  | ChatHistoryResetResult;

function projectHistoryState(
  result: Pick<ChatHistoryDeltaResult, "stateRevision" | "pendingInputs">,
  sessionInfo: GatewaySessionRow | undefined,
  previous?: ChatHistoryState,
): ChatHistoryState | undefined {
  if (!result.stateRevision) {
    return undefined;
  }
  return {
    stateRevision: {
      ...result.stateRevision,
      ...(previous?.commands ? { commands: previous.stateRevision.commands } : {}),
    },
    ...(previous?.commands ? { commands: previous.commands } : {}),
    pendingInputs: result.pendingInputs,
    sessionInfo,
  };
}

async function requestChatSessionSnapshot(
  client: GatewayBrowserClient,
  sessionKey: string,
  consumerOwner: object,
  isCurrentConsumer: () => boolean,
  cursor?: string,
  signal?: AbortSignal,
): Promise<ChatSessionSnapshotRequestResult> {
  const method = "chat.history";
  const requestModeKey = cursor === undefined ? "page" : `cursor:${cursor}`;
  const requestKey = `prefetch\u0000${method}\u0000${sessionKey}\u0000${requestModeKey}`;
  const result = await requestSharedHistory(
    null,
    client,
    requestKey,
    method,
    sessionKey,
    undefined,
    consumerOwner,
    { isCurrent: isCurrentConsumer, signal },
    cursor,
  );
  if (isHistoryCursor(result)) {
    if (result.kind === "reset") {
      return result;
    }
    if (!result.sessionInfo) {
      throw new Error("chat history delta omitted uncached session metadata");
    }
    return { ...result, sessionInfo: result.sessionInfo };
  }
  const sessionInfo = result.sessionInfo;
  return {
    kind: "snapshot",
    windowReset: result.windowReset,
    snapshot: {
      ...(result.deltaCursor !== undefined ? { deltaCursor: result.deltaCursor } : {}),
      ...(Object.hasOwn(sessionInfo ?? {}, "activeLeafEntryId")
        ? { displayedLeafEntryId: sessionInfo?.activeLeafEntryId?.trim() || null }
        : {}),
      transcriptMetadata: sessionInfo ? projectChatTranscriptMetadata(sessionInfo) : undefined,
      messages: visibleChatHistoryMessages(result.messages),
      pagination: resolveChatHistoryPagination(result),
      sessionId: historySessionId(result),
      historyState: projectHistoryState(result, sessionInfo),
    },
  };
}

export async function refreshSessionHistory({
  client,
  sessionKey,
  snapshotKey,
  activityAt,
  cache,
  snapshotHost,
  store,
  owner,
  signal,
  isTargetCurrent,
}: {
  client: GatewayBrowserClient;
  sessionKey: string;
  snapshotKey: string;
  activityAt: number;
  cache: ChatMessageCache;
  snapshotHost: Parameters<typeof readChatSessionSnapshot>[1];
  store: SessionSnapshotStore;
  owner: object;
  signal: AbortSignal;
  isTargetCurrent: () => boolean;
}): Promise<boolean> {
  let ownsCache = store.captureReadScope(snapshotKey);
  const isCurrent = () => !signal.aborted && isTargetCurrent() && ownsCache.isCurrent();
  const target = { sessionKey };
  const readSnapshot = () => readChatSessionSnapshot(cache, snapshotHost, target);
  const cacheSnapshot = (value: ChatSessionSnapshot) =>
    cacheChatSessionSnapshot(cache, snapshotHost, target, value);
  try {
    let existing = readSnapshot();
    if (!existing && store.readSavedAt(snapshotKey) !== null) {
      existing = await store.warm(snapshotKey);
      if (!isCurrent()) {
        return false;
      }
      if (existing) {
        cacheSnapshot(existing);
        ownsCache.dispose();
        ownsCache = store.captureReadScope(snapshotKey);
      }
    }
    const savedInfo = existing?.historyState?.sessionInfo;
    if (savedInfo && sessionActivityAt(savedInfo) >= activityAt) {
      return false;
    }
    let result = await requestChatSessionSnapshot(
      client,
      sessionKey,
      owner,
      isCurrent,
      readChatSnapshotCursor(existing),
      signal,
    );
    if (!isCurrent()) {
      return true;
    }
    if (result.kind === "reset") {
      if (existing?.deltaCursor !== undefined) {
        const { deltaCursor: _deltaCursor, ...withoutCursor } = existing;
        cacheSnapshot(withoutCursor);
        ownsCache.dispose();
        ownsCache = store.captureReadScope(snapshotKey);
      }
      existing = null;
      result = await requestChatSessionSnapshot(
        client,
        sessionKey,
        owner,
        isCurrent,
        undefined,
        signal,
      );
      if (!isCurrent()) {
        return true;
      }
    }
    let cached: ChatSessionSnapshot;
    if (result.kind === "delta") {
      for (const payload of result.messages) {
        const event = asOptionalRecord(payload);
        if (!event || !Object.hasOwn(event, "message")) {
          continue;
        }
        appendChatMessageToCache(cache, snapshotHost, target, event.message, event);
      }
      const updated = readSnapshot();
      if (!updated) {
        return true;
      }
      cached = {
        ...updated,
        ...(result.inFlightRun ? {} : { deltaCursor: result.deltaCursor }),
        ...(Object.hasOwn(result.sessionInfo, "activeLeafEntryId")
          ? { displayedLeafEntryId: result.sessionInfo.activeLeafEntryId?.trim() || null }
          : {}),
        sessionId: result.sessionInfo.sessionId?.trim() || updated.sessionId,
        transcriptMetadata: projectChatTranscriptMetadata(result.sessionInfo),
        historyState: projectHistoryState(result, result.sessionInfo, updated.historyState),
      };
    } else if (result.kind === "snapshot") {
      cached = result.snapshot;
      if (
        !result.windowReset &&
        existing?.sessionId &&
        existing.sessionId === cached.sessionId &&
        (existing.displayedLeafEntryId ?? null) === (cached.displayedLeafEntryId ?? null)
      ) {
        if (cached.pagination.hasMore) {
          const tail = mergeHistoryTail({
            sameLeaf: true,
            requireOverlap: true,
            previousMessages: existing.messages.filter(nativeHistoryMessageSourceIdentity),
            previousPagination: existing.pagination,
            messages: cached.messages,
            nextPagination: cached.pagination,
          });
          cached.messages = tail.messages;
          cached.pagination = tail.pagination;
        }
        cached.messages = reconcileCachedReply(existing.messages, cached.messages);
      }
    } else {
      throw new Error("chat history page request returned a cursor reset");
    }
    cacheSnapshot(cached);
  } catch (error) {
    if (!signal.aborted) {
      console.debug(`[chat-session-prefetch] history fetch failed for ${sessionKey}`, error);
    }
  } finally {
    ownsCache.dispose();
  }
  return true;
}
