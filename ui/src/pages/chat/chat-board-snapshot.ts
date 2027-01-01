import { chatHistoryRequests } from "./chat-history-state.ts";
import {
  cacheChatSessionSnapshot,
  readChatSessionSnapshot,
  type ChatMessageCache,
} from "./session-message-cache.ts";

type ChatMessageCacheHost = Parameters<typeof cacheChatSessionSnapshot>[1];
type ChatMessageCacheTarget = Parameters<typeof cacheChatSessionSnapshot>[2];

function cacheChatBoardSnapshot(
  cache: ChatMessageCache,
  host: ChatMessageCacheHost,
  target: ChatMessageCacheTarget,
  snapshot: unknown,
  receivedAtMs: number,
): void {
  const existing = readChatSessionSnapshot(cache, host, target);
  if (snapshot !== null ? existing?.board?.snapshot === snapshot : existing?.board === null) {
    return;
  }
  cacheChatSessionSnapshot(cache, host, target, {
    ...(existing ?? { messages: [], pagination: { hasMore: false }, sessionId: null }),
    board: snapshot !== null ? { snapshot, receivedAtMs } : null,
  });
}

export function cacheChatBoardSnapshotAfterHydration(
  host: ChatMessageCacheHost & { chatMessagesBySession: ChatMessageCache },
  target: ChatMessageCacheTarget,
  snapshot: unknown,
  receivedAtMs: number,
  isCurrent: () => boolean,
): void {
  const persist = () => {
    if (isCurrent()) {
      cacheChatBoardSnapshot(host.chatMessagesBySession, host, target, snapshot, receivedAtMs);
    }
  };
  const hydration = chatHistoryRequests(host).initialSnapshotHydration;
  if (hydration) {
    void hydration.promise.then(persist);
  } else {
    persist();
  }
}
