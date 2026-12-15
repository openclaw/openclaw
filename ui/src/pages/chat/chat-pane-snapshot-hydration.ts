import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import { mergeStoredChatSessionSnapshot } from "./chat-board-snapshot.ts";
import { projectChatFields } from "./chat-field-projection.ts";
import { chatHistoryRequests, type InitialChatSnapshotHydration } from "./chat-history-state.ts";
import { ChatPaneReplyNavigation } from "./chat-pane-reply-navigation.ts";
import { chatRunPresentation } from "./chat-run-presentation.ts";
import { preloadChatQueue } from "./components/chat-composer-regions.tsx";
import {
  applyChatCacheSnapshot,
  cacheChatSessionSnapshot,
  readChatSessionSnapshot,
  resolveChatSnapshotKey,
  type ChatSessionSnapshot,
} from "./session-message-cache.ts";
import { snapshotStoreGeneration } from "./session-snapshot-invalidation-events.ts";

export abstract class ChatPaneSnapshotHydration extends ChatPaneReplyNavigation {
  protected hydrateStoredChatSnapshot(
    state: NonNullable<ChatPaneSnapshotHydration["state"]>,
    sessionKey: string,
  ): void {
    if (!this.sessionSnapshotStore) {
      return;
    }
    const target = { sessionKey };
    const cache = state.chatMessagesBySession;
    const cacheKey = resolveChatSnapshotKey(state, target);
    if (this.sessionSnapshotStore.readSavedAt(cacheKey) !== null) {
      void preloadChatQueue();
    }
    const generation = snapshotStoreGeneration;
    const requests = chatHistoryRequests(state);
    const isCurrent = () =>
      requests.initialSnapshotHydration === hydration &&
      generation === snapshotStoreGeneration &&
      this.state === state &&
      this.ownsChatSnapshot(target) &&
      areUiSessionKeysEquivalent(state.sessionKey, sessionKey) &&
      resolveChatSnapshotKey(state, target) === cacheKey;
    const restoreBoard = (storedBoard: ChatSessionSnapshot["board"]) => {
      const { board = storedBoard } = readChatSessionSnapshot(cache, state, target) ?? {};
      if (isCurrent() && board) {
        this.resolveBoardProvider();
        this.boardProviderLease?.restoreSnapshot(board.snapshot, board.receivedAtMs);
      }
    };
    const adoptSnapshot = async (storedSnapshot: ChatSessionSnapshot | null) => {
      if (
        isCurrent() &&
        storedSnapshot?.historyState?.pendingInputs?.items.some(
          (item) => item.queued && !item.steerNow,
        )
      ) {
        await preloadChatQueue();
      }
      if (!isCurrent()) {
        return;
      }
      const cached = mergeStoredChatSessionSnapshot(cache, state, target, storedSnapshot);
      if (!requests.acceptedHistory && cached) {
        chatRunPresentation(state).batch(() => applyChatCacheSnapshot(state, cached));
        cacheChatSessionSnapshot(cache, state, target, { ...cached, messages: state.chatMessages });
        this.syncSessionReactions();
        if (cached.progressCard !== undefined) {
          const progressTarget = this.resolveChatReadTarget();
          if (progressTarget) {
            this.progressCards.hydrate(progressTarget, cached.progressCard);
          }
        }
      }
      restoreBoard(storedSnapshot?.board);
    };
    const hydration: InitialChatSnapshotHydration = {
      titlePending: true,
      sessionKey,
      connected: this.context.gateway.snapshot.phase === "connected",
      promise: Promise.resolve(),
    };
    requests.initialSnapshotHydration = projectChatFields(hydration, ["titlePending"]);
    const ready = this.sessionSnapshotStore.readReady(cacheKey);
    hydration.promise = (
      ready ? adoptSnapshot(ready) : this.sessionSnapshotStore.read(cacheKey).then(adoptSnapshot)
    )
      .catch(() => undefined)
      .finally(() => {
        hydration.titlePending = false;
        if (requests.initialSnapshotHydration === hydration) {
          delete requests.initialSnapshotHydration;
        }
      });
  }
}
