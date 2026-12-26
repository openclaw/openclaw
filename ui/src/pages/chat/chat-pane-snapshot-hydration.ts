import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import { mergeStoredChatSessionSnapshot } from "./chat-board-snapshot.ts";
import { projectChatFields } from "./chat-field-projection.ts";
import { chatHistoryRequests, type InitialChatSnapshotHydration } from "./chat-history-state.ts";
import { ChatPaneReplyNavigation } from "./chat-pane-reply-navigation.ts";
import { applySessionMessagePayload } from "./session-message-apply.ts";
import {
  applyChatCacheSnapshot,
  cacheChatSessionSnapshot,
  readChatHistoryCursor,
  readChatSessionSnapshot,
  resolveChatSnapshotKey,
  type ChatSessionSnapshot,
} from "./session-message-cache.ts";
import type { PrefetchedChatHistory } from "./session-prefetch-history.ts";
import { snapshotStoreGeneration } from "./session-snapshot-invalidation-events.ts";

export abstract class ChatPaneSnapshotHydration extends ChatPaneReplyNavigation {
  /**
   * Paints a preload that was still loading when this pane opened. The opening read stays
   * authoritative, so the pane keeps the cursor that read was sent with.
   */
  adoptPrefetchedHistory(history: PrefetchedChatHistory, requestedCursor?: string): void {
    const state = this.state;
    if (
      !state ||
      chatHistoryRequests(state).acceptedHistory ||
      !this.ownsChatSnapshot({ sessionKey: state.sessionKey }) ||
      readChatHistoryCursor(state) !== requestedCursor
    ) {
      return;
    }
    if (history.kind === "delta") {
      const runActive = isSessionRunStateActive(history.sessionInfo);
      for (const payload of history.messages) {
        applySessionMessagePayload(state, payload, runActive, { kind: "history-delta" });
      }
      return;
    }
    // A page can be shorter than the saved copy, which only the opening read may reconcile.
    if (state.chatMessages.length === 0) {
      applyChatCacheSnapshot(state, { ...history.snapshot, deltaCursor: undefined });
      this.syncSessionReactions();
    }
  }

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
    const adoptSnapshot = (storedSnapshot: ChatSessionSnapshot | null) => {
      if (!isCurrent()) {
        return;
      }
      const cached = mergeStoredChatSessionSnapshot(cache, state, target, storedSnapshot);
      if (!requests.acceptedHistory && cached) {
        applyChatCacheSnapshot(state, cached);
        // Reuse the stored wrapper when reconciliation kept every saved row; a fresh
        // wrapper would defeat the snapshot store's identity check and schedule a save.
        cacheChatSessionSnapshot(
          cache,
          state,
          target,
          state.chatMessages === cached.messages
            ? cached
            : { ...cached, messages: state.chatMessages },
        );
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
    if (ready) {
      adoptSnapshot(ready);
    }
    hydration.promise = (
      ready ? Promise.resolve() : this.sessionSnapshotStore.read(cacheKey).then(adoptSnapshot)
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
