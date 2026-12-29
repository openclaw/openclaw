import { getSafeSessionStorage } from "../../local-storage.ts";
import type { SessionState } from "../sessions/session-capability.ts";
import {
  areUiSessionKeysEquivalent,
  resolveStoredUiConversationIdentity,
} from "../sessions/session-key.ts";
import {
  hasValidQueuedRoutingSessionKey,
  sameQueuedDeliveryVersion,
} from "./outbox-store-codec.ts";
import {
  nextDraftRevision,
  readDraftRevisionState,
  rememberDraftAttempt,
  rememberDraftRevision,
} from "./outbox-store-draft-state.ts";
import { storedChatDraftScopeKey, type StoredChatOutboxScope } from "./outbox-store-scope.ts";
import {
  hasStoredComposerDraftInput,
  storageTargetForComposer,
  storedChatOutboxScopeKey,
  writeStoredOutboxStore,
  readStoredOutboxStore,
  notifyStoredChatOutboxChanges,
  type ChatComposerScope,
} from "./outbox-store.ts";
type StoredComposerRetirementTarget = SessionState["deletedSessions"][number];

export function retireStoredComposerDrafts(
  state: ChatComposerScope,
  targets: readonly StoredComposerRetirementTarget[],
) {
  const storageTarget = storageTargetForComposer(state);
  if (targets.length === 0) {
    return { gatewayOwner: storageTarget.gatewayOwner, retirements: [], storageFailed: false };
  }
  const storage = getSafeSessionStorage();
  if (!storage) {
    return {
      gatewayOwner: storageTarget.gatewayOwner,
      retirements: targets.flatMap((target) => {
        if (!target.key.trim()) {
          return [];
        }
        return [
          {
            scope: { sessionKey: target.key, agentId: target.agentId },
            minimumRevision: target.retireBeforeRevision,
            retireBeforeRevision: target.retireBeforeRevision,
          },
        ];
      }),
      storageFailed: true,
    };
  }

  const retirements: {
    scope: StoredChatOutboxScope;
    minimumRevision: number;
    retireBeforeRevision: number;
  }[] = [];
  const written = new Set<string>();
  const retiredDrafts = new Set<string>();
  let visibleChanged = false;
  try {
    const store = readStoredOutboxStore(storage, storageTarget);
    for (const target of targets) {
      if (!target.key.trim()) {
        return { gatewayOwner: storageTarget.gatewayOwner, retirements, storageFailed: true };
      }
      const scope = { sessionKey: target.key, agentId: target.agentId };
      const stored = resolveStoredUiConversationIdentity(state, target.key, target.agentId);
      for (const sessionKey of new Set([target.key, stored.sessionKey])) {
        const outboxScope = { sessionKey, agentId: target.agentId };
        const outboxKey = storedChatOutboxScopeKey(outboxScope);
        const outbox = store.sessions[outboxKey];
        if (!outbox?.queue) {
          continue;
        }
        const remaining = outbox.queue.filter(
          (item) =>
            item.createdAt >= target.retireBeforeRevision ||
            !hasValidQueuedRoutingSessionKey(item, outboxScope) ||
            !areUiSessionKeysEquivalent(item.routingSessionKey ?? sessionKey, target.key),
        );
        if (remaining.length !== outbox.queue.length) {
          outbox.queue = remaining.length ? remaining : undefined;
          written.add(outboxKey);
          visibleChanged = true;
        }
      }
      const storeSessionKey = storedChatDraftScopeKey(scope);
      const session = store.sessions[storeSessionKey];
      const storedRevision = session?.draftRevision ?? 0;
      const currentRevision = readDraftRevisionState(
        storage,
        storageTarget.key,
        storeSessionKey,
        storedRevision,
      ).latestAttempt;
      let minimumRevision = target.retireBeforeRevision;
      if (storedRevision < target.retireBeforeRevision) {
        minimumRevision = nextDraftRevision(Math.max(currentRevision, target.retireBeforeRevision));
        rememberDraftAttempt(storage, storageTarget.key, storeSessionKey, minimumRevision);
        visibleChanged ||= hasStoredComposerDraftInput(session ?? {});
        store.sessions[storeSessionKey] = {
          ...(session?.queue
            ? { queue: session.queue, awaitingDefaults: session.awaitingDefaults }
            : {}),
          draftRevision: minimumRevision,
          updatedAt: Date.now(),
        };
        written.add(storeSessionKey);
        retiredDrafts.add(storeSessionKey);
      }
      retirements.push({
        scope,
        minimumRevision,
        retireBeforeRevision: target.retireBeforeRevision,
      });
    }
    if (written.size === 0) {
      return { gatewayOwner: storageTarget.gatewayOwner, retirements, storageFailed: false };
    }
    writeStoredOutboxStore(storage, storageTarget, store);
    const persisted = readStoredOutboxStore(storage, storageTarget);
    for (const storeSessionKey of written) {
      const expected = store.sessions[storeSessionKey];
      const session = persisted.sessions[storeSessionKey];
      const revisionMatches = session
        ? session.draftRevision === expected?.draftRevision
        : !retiredDrafts.has(storeSessionKey);
      const queue = session?.queue ?? [];
      if (
        !revisionMatches ||
        session?.draft !== expected?.draft ||
        hasStoredComposerDraftInput(session ?? {}) !==
          hasStoredComposerDraftInput(expected ?? {}) ||
        queue.length !== (expected?.queue?.length ?? 0) ||
        expected?.queue?.some((item, i) => !queue[i] || !sameQueuedDeliveryVersion(item, queue[i]))
      ) {
        return { gatewayOwner: storageTarget.gatewayOwner, retirements, storageFailed: true };
      }
      rememberDraftRevision(storage, storageTarget.key, storeSessionKey, session?.draftRevision);
    }
    if (visibleChanged) {
      notifyStoredChatOutboxChanges();
    }
    return { gatewayOwner: storageTarget.gatewayOwner, retirements, storageFailed: false };
  } catch {
    return { gatewayOwner: storageTarget.gatewayOwner, retirements, storageFailed: true };
  }
}
