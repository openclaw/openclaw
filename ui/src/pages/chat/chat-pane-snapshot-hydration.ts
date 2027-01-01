import { readOfflineStorageScope } from "../../app/boot-record.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { hasOperatorSelfReadAccess } from "../../app/operator-access.ts";
import type { SessionRowObservation } from "../../lib/sessions/session-capability.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { projectChatFields } from "./chat-field-projection.ts";
import {
  chatHistoryRequests,
  getAcceptedChatHistorySessionId,
  type InitialChatSnapshotHydration,
} from "./chat-history-state.ts";
import { ChatPaneReplyNavigation } from "./chat-pane-reply-navigation.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { resolveChatAgentId } from "./chat-state-route.ts";
import {
  applyChatCacheSnapshot,
  cacheChatSessionSnapshot,
  readChatSessionSnapshot,
  resolveChatSnapshotKey,
  type ChatSessionSnapshot,
} from "./session-message-cache.ts";
import { snapshotStoreGeneration } from "./session-snapshot-invalidation-events.ts";
import { resolveChatSnapshotSourceId } from "./session-snapshot-key.ts";

export abstract class ChatPaneSnapshotHydration extends ChatPaneReplyNavigation {
  protected chatSnapshotOwner(state: ChatPageHost) {
    const gateway = this.context.gateway;
    const owner = gatewayPresentationScope(gateway);
    const { client, phase, selfUser, hello, accessLost } = gateway.snapshot;
    if (!client || state.client !== client || accessLost) {
      return undefined;
    }
    if (!state.connected) {
      return owner.writerReady && (phase === "offline" || phase === "reconnecting")
        ? owner
        : undefined;
    }
    const confirmed = hello?.auth?.recoveryScope ?? readOfflineStorageScope(state);
    return phase === "connected" &&
      selfUser !== undefined &&
      state.selfUser?.id === selfUser?.id &&
      confirmed &&
      confirmed === readOfflineStorageScope({ client }) &&
      hasOperatorSelfReadAccess(state.hello?.auth ?? null)
      ? owner
      : undefined;
  }

  protected retainChatSnapshotAdmission(observation: SessionRowObservation | null): void {
    const state = this.state;
    if (!state?.connected) {
      return;
    }
    const cached = state.chatMessagesBySession.get(resolveChatSnapshotKey(state, state));
    if (!cached) {
      return;
    }
    const owner = this.chatSnapshotOwner(state);
    if (
      !owner ||
      !observation?.isCurrent() ||
      !state.currentSessionId ||
      observation.row?.sessionId !== state.currentSessionId ||
      cached.snapshot.sessionId !== state.currentSessionId ||
      chatHistoryRequests(state).subscriptionError
    ) {
      delete cached.admission;
    } else if (this.presented) {
      cached.admission = {
        owner,
        generation: snapshotStoreGeneration,
        sourceId: resolveChatSnapshotSourceId(state),
        revision: this.context.sessions.rowRevision(observation.row),
      };
    }
  }

  protected hydrateStoredChatSnapshot(
    state: ChatPageHost,
    sessionKey: string,
    observation?: SessionRowObservation,
  ): void {
    if (state.connected !== Boolean(observation)) {
      return;
    }
    const owner = this.chatSnapshotOwner(state);
    if (!owner) {
      return;
    }
    const target = { sessionKey };
    const cache = state.chatMessagesBySession;
    const cacheKey = resolveChatSnapshotKey(state, target);
    const entry = cache.get(cacheKey);
    const sessionId = observation ? observation.row?.sessionId : entry?.snapshot.sessionId;
    const admission = entry?.admission;
    const canRead = () =>
      observation
        ? observation.isCurrent() && observation.row?.sessionId === sessionId
        : admission?.owner === owner &&
          admission.generation === snapshotStoreGeneration &&
          admission.sourceId === resolveChatSnapshotSourceId(state) &&
          sessionId != null &&
          this.context.sessions.canReadOffline(
            { key: sessionKey, agentId: resolveChatAgentId(state) },
            sessionId,
            admission.revision,
          ) &&
          cache.get(cacheKey)?.admission === admission;
    if (!sessionId || !canRead()) {
      return;
    }
    const generation = snapshotStoreGeneration;
    const ownsConnection = captureChatConnectionOwner(state, Boolean(observation));
    const requests = chatHistoryRequests(state);
    const isCurrent = () =>
      (requests.initialSnapshotHydration === hydration ||
        (!requests.initialSnapshotHydration && state.currentSessionId === sessionId)) &&
      generation === snapshotStoreGeneration &&
      this.state === state &&
      ownsConnection() &&
      this.chatSnapshotOwner(state) === owner &&
      canRead() &&
      this.ownsChatSnapshot(target) &&
      areUiSessionKeysEquivalent(state.sessionKey, sessionKey) &&
      resolveChatSnapshotKey(state, target) === cacheKey;
    const adoptSnapshot = (stored: ChatSessionSnapshot | null) => {
      if (
        !isCurrent() ||
        stored?.sessionId !== sessionId ||
        (state.currentSessionId && state.currentSessionId !== sessionId) ||
        (requests.acceptedHistory && getAcceptedChatHistorySessionId(state) !== sessionId) ||
        requests.subscriptionError
      ) {
        return;
      }
      const latest = readChatSessionSnapshot(cache, state, target);
      const current =
        latest === memory && latest?.sessionId && latest.sessionId !== sessionId ? null : latest;
      const cached = current?.sessionId || current?.messages.length ? current : stored;
      if (cached.sessionId !== sessionId) {
        return;
      }
      const { board = stored.board } = current ?? {};
      if (!state.currentSessionId) {
        applyChatCacheSnapshot(state, cached);
        cacheChatSessionSnapshot(cache, state, target, {
          ...cached,
          board,
          messages: state.chatMessages,
        });
        this.syncSessionReactions();
        if (cached.progressCard !== undefined) {
          const progressTarget = this.resolveChatReadTarget();
          if (progressTarget) {
            this.progressCards.hydrate(progressTarget, cached.progressCard);
          }
        }
      } else if (current && board && board !== current.board) {
        cacheChatSessionSnapshot(cache, state, target, { ...current, board });
      }
      if (board && isCurrent()) {
        this.resolveBoardProvider();
        this.boardProviderLease?.restoreSnapshot(board.snapshot, board.receivedAtMs);
      }
    };
    const hydration: InitialChatSnapshotHydration = {
      titlePending: true,
      sessionKey,
      promise: Promise.resolve(),
    };
    requests.initialSnapshotHydration = projectChatFields(hydration, ["titlePending"]);
    const memory = readChatSessionSnapshot(cache, state, target);
    const ready =
      !observation || (memory?.sessionId === sessionId && memory.board !== undefined)
        ? memory
        : this.sessionSnapshotStore?.readReady(cacheKey);
    if (ready?.sessionId === sessionId) {
      adoptSnapshot(ready);
    } else if (memory?.sessionId) {
      adoptSnapshot(memory);
    }
    hydration.promise = (
      ready?.sessionId === sessionId || !this.sessionSnapshotStore
        ? Promise.resolve()
        : this.sessionSnapshotStore.read(cacheKey, true).then(adoptSnapshot)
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
