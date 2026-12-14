import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { requestChatSessionSnapshot } from "./chat-history-snapshot-request.runtime.ts";
import {
  appendChatMessageToCache,
  cacheChatSessionSnapshot,
  projectChatTranscriptMetadata,
  readChatSessionSnapshot,
  type ChatMessageCache,
} from "./session-message-cache.ts";
import type { ChatSessionSnapshot } from "./session-snapshot-contract.ts";
import type { SessionSnapshotStore } from "./session-snapshot-store.ts";

export async function prefetchSessionHistory({
  client,
  sessionKey,
  snapshotKey,
  cache,
  snapshotHost,
  store,
  owner,
  signal,
  isTargetCurrent,
  stillIntended,
  isOpen,
  noteAttempt,
}: {
  client: GatewayBrowserClient;
  sessionKey: string;
  snapshotKey: string;
  cache: ChatMessageCache;
  snapshotHost: Parameters<typeof readChatSessionSnapshot>[1];
  store: SessionSnapshotStore;
  owner: object;
  signal: AbortSignal;
  isTargetCurrent: () => boolean;
  stillIntended: () => boolean;
  isOpen: () => boolean;
  noteAttempt: () => void;
}) {
  let ownsCache = store.captureReadScope(snapshotKey);
  const isCurrent = () => !signal.aborted && isTargetCurrent() && ownsCache.isCurrent();
  const mayRequest = () => isCurrent() && stillIntended();
  const target = { sessionKey };
  const readSnapshot = () => readChatSessionSnapshot(cache, snapshotHost, target);
  const cacheSnapshot = (value: ChatSessionSnapshot) =>
    cacheChatSessionSnapshot(cache, snapshotHost, target, value);
  try {
    if (!mayRequest() || isOpen()) {
      return;
    }
    let existing = readSnapshot();
    if (!existing && store.readSavedAt(snapshotKey) !== null) {
      existing = await store.read(snapshotKey);
      if (!mayRequest()) {
        return;
      }
      if (existing) {
        cacheSnapshot(existing);
        ownsCache.dispose();
        ownsCache = store.captureReadScope(snapshotKey);
      }
    }
    noteAttempt();
    let result = await requestChatSessionSnapshot(
      client,
      sessionKey,
      owner,
      mayRequest,
      existing?.deltaCursor,
      signal,
    );
    if (!isCurrent()) {
      return;
    }
    if (result.kind === "reset") {
      if (existing?.deltaCursor !== undefined) {
        const { deltaCursor: _deltaCursor, ...withoutCursor } = existing;
        cacheSnapshot(withoutCursor);
        existing = withoutCursor;
        ownsCache.dispose();
        ownsCache = store.captureReadScope(snapshotKey);
      }
      if (!mayRequest()) {
        return;
      }
      result = await requestChatSessionSnapshot(
        client,
        sessionKey,
        owner,
        mayRequest,
        undefined,
        signal,
      );
      if (!isCurrent()) {
        return;
      }
    }
    if (isOpen()) {
      return;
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
        return;
      }
      cached = {
        ...updated,
        ...(result.inFlightRun ? {} : { deltaCursor: result.deltaCursor }),
        ...(Object.hasOwn(result.sessionInfo, "activeLeafEntryId")
          ? { displayedLeafEntryId: result.sessionInfo.activeLeafEntryId?.trim() || null }
          : {}),
        sessionId: result.sessionInfo.sessionId?.trim() || updated.sessionId,
        transcriptMetadata: projectChatTranscriptMetadata(result.sessionInfo),
      };
    } else if (result.kind === "snapshot") {
      cached = result.snapshot;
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
}
