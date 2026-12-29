import { isIncognitoSessionKey } from "../../../../src/shared/incognito-session-key.js";
import { notifyListeners } from "../../../../src/shared/listeners.js";
import { readOfflineStorageScope } from "../../app/boot-record.ts";
import { getSafeSessionStorage } from "../../local-storage.ts";
import {
  resolveStoredUiConversationIdentity,
  resolveUiConversationIdentity,
} from "../sessions/session-key.ts";
import { compareChatQueueOrder } from "./chat-queue-order.ts";
import type { ChatQueueItem, DurableChatDraftPresence } from "./chat-types.ts";
import { subscribeDurableComposerDraftChanges } from "./composer-draft-changes.ts";
import { listDurableChatDraftPresence } from "./composer-draft-store.ts";
import {
  chatOutboxAttentionOwners,
  outboxOwnerKey,
  storedChatOutboxItemNeedsReview,
  subscribeChatOutboxAttentionChanges,
} from "./outbox-owner-registry.ts";
import type { StoredComposerSession } from "./outbox-store-codec.ts";
import {
  needsSeparateDraftKey,
  outboxPayloadMatchesOwner,
  CHAT_DRAFT_PREFIX,
} from "./outbox-store-scope.ts";
import type { StoredChatOutboxScope } from "./outbox-store-scope.ts";
import {
  hasStoredComposerDraftInput,
  readProjectedOutboxStore,
  parseStoredChatOutboxScope,
  resolvePendingComposerSessions,
  storedChatOutboxScopeKey,
  storageTargetForComposer,
  subscribeStoredChatOutboxChanges,
  writeStoredOutboxStore,
  type ChatComposerScope,
} from "./outbox-store.ts";

export type StoredChatOutbox = StoredChatOutboxScope & { queue: ChatQueueItem[] };
export type StoredSidebarSessionFacts = StoredChatOutboxScope & {
  hasComposerDraft: boolean;
  outboxAttentionCount: number;
};
type StoredOutboxSummary = ReturnType<typeof summarizeStoredChatOutboxes>["summary"];
/** retainSessions only matters to a summary that caches per-session answers. */
export type SidebarOutboxSummary = Pick<
  StoredOutboxSummary,
  "total" | "attentionCountForSession" | "hasSessionDraft"
> &
  Partial<Pick<StoredOutboxSummary, "retainSessions">>;

type StoredOutboxReaderScope = ChatComposerScope &
  Required<Pick<ChatComposerScope, "client" | "connected">>;

export function createStoredChatOutboxReader() {
  let cached: {
    inputs: readonly unknown[];
    summary: ReturnType<typeof summarizeStoredChatOutboxes>["summary"];
    signature: string;
    attentionOwner: ReturnType<typeof chatOutboxAttentionOwners.get>;
    attentionRevision: number | undefined;
  } | null = null;
  let lastState: StoredOutboxReaderScope | undefined;
  const listeners = new Set<() => void>();
  let owner: { gatewayOwner: string; recoveryScope: string } | undefined;
  let presence: ReadonlyMap<string, DurableChatDraftPresence> | undefined;
  let generation = 0;
  let stale = true;
  let loading = false;
  let unsubscribeDurable: (() => void) | undefined;
  let unsubscribeTab: (() => void) | undefined;
  let unsubscribeAttention: (() => void) | undefined;
  const invalidate = () => {
    cached = null;
  };
  const notify = () => {
    invalidate();
    notifyListeners(listeners, undefined, (error) =>
      console.error("[openclaw] stored outbox reader listener failed", error),
    );
  };
  const markStale = () => {
    generation += 1;
    stale = true;
  };
  const readInputs = (state: StoredOutboxReaderScope) => [
    state.settings?.gatewayUrl,
    state.assistantAgentId,
    state.agentsList,
    state.hello,
    state.client,
    state.client?.recoveryScope,
    state.client?.recoveryScopeReady,
    owner?.recoveryScope,
    state.connected,
    presence,
  ];
  const refreshProjection = (update?: () => void) => {
    const previous = cached;
    const inputs = lastState ? readInputs(lastState) : undefined;
    update?.();
    if (
      previous &&
      lastState &&
      inputs?.every((value, index) => Object.is(value, previous.inputs[index])) &&
      summarizeStoredChatOutboxes(lastState, presence).signature === previous.signature
    ) {
      previous.inputs = readInputs(lastState);
      return previous;
    }
    notify();
    return null;
  };
  const updatePresence = (nextPresence: typeof presence) =>
    refreshProjection(() => {
      presence = nextPresence;
      stale = false;
    });
  const loadPresence = async () => {
    if (loading || !stale || !owner || !listeners.size) {
      return;
    }
    loading = true;
    const loadOwner = owner;
    const loadGeneration = generation;
    try {
      unsubscribeDurable ??= subscribeDurableComposerDraftChanges(() => {
        markStale();
        void loadPresence();
      });
      const result = await listDurableChatDraftPresence(loadOwner);
      if (loadGeneration !== generation) {
        return;
      }
      updatePresence(result.status === "ready" ? result.presence : undefined);
    } catch {
      if (loadGeneration === generation) {
        updatePresence(undefined);
      }
    } finally {
      loading = false;
      void loadPresence();
    }
  };
  return {
    invalidate,
    subscribe(listener: () => void) {
      listeners.add(listener);
      unsubscribeTab ??= subscribeStoredChatOutboxChanges(notify);
      unsubscribeAttention ??= subscribeChatOutboxAttentionChanges((key) => {
        if (!lastState || key !== outboxOwnerKey(lastState)) {
          return;
        }
        const attentionOwner = chatOutboxAttentionOwners.get(key);
        const previous = refreshProjection();
        if (previous) {
          previous.attentionOwner = attentionOwner;
          previous.attentionRevision = attentionOwner?.attentionRevision;
        }
      });
      void loadPresence();
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          unsubscribeTab?.();
          unsubscribeTab = undefined;
          unsubscribeAttention?.();
          unsubscribeAttention = undefined;
          unsubscribeDurable?.();
          unsubscribeDurable = undefined;
          markStale();
          presence = undefined;
          invalidate();
        }
      };
    },
    read(state: StoredOutboxReaderScope) {
      lastState = state;
      const gatewayOwner = storageTargetForComposer(state).gatewayOwner;
      const recoveryScope = readOfflineStorageScope(state);
      if (owner?.gatewayOwner !== gatewayOwner || owner?.recoveryScope !== recoveryScope) {
        owner = recoveryScope ? { gatewayOwner, recoveryScope } : undefined;
        presence = undefined;
        markStale();
      }
      void loadPresence();
      const inputs = readInputs(state);
      const attentionOwner = chatOutboxAttentionOwners.get(outboxOwnerKey(state));
      const previous = cached;
      if (
        previous &&
        previous.attentionOwner === attentionOwner &&
        previous.attentionRevision === attentionOwner?.attentionRevision &&
        inputs.every((value, index) => Object.is(value, previous.inputs[index]))
      ) {
        return previous.summary;
      }
      cached = {
        inputs,
        attentionOwner,
        attentionRevision: attentionOwner?.attentionRevision,
        ...summarizeStoredChatOutboxes(state, presence),
      };
      return cached.summary;
    },
  };
}

function listStoredComposerRows(state: ChatComposerScope): {
  available: boolean;
  rows: Array<{ scopeKey: string; scope: StoredChatOutboxScope; session: StoredComposerSession }>;
} {
  const storage = getSafeSessionStorage();
  if (!storage) {
    return { available: false, rows: [] };
  }
  try {
    const target = storageTargetForComposer(state);
    const store = readProjectedOutboxStore(storage, target);
    if (resolvePendingComposerSessions(store, state)) {
      // A projected destination is usable only after its storage move commits.
      writeStoredOutboxStore(storage, target, store);
    }
    const rows = Object.entries(store.sessions).flatMap(([key, session]) => {
      const scope = parseStoredChatOutboxScope(key);
      return scope
        ? [
            {
              scopeKey: key,
              scope,
              session: {
                ...session,
                queue: session.queue?.filter((item) => outboxPayloadMatchesOwner(state, item)),
              },
            },
          ]
        : [];
    });
    return { available: true, rows };
  } catch {
    return { available: false, rows: [] };
  }
}

export function listStoredChatOutboxesResult(
  state: ChatComposerScope,
): { status: "ready"; outboxes: StoredChatOutbox[] } | { status: "unavailable" } {
  const result = listStoredComposerRows(state);
  if (!result.available) {
    return { status: "unavailable" };
  }
  const outboxes = result.rows
    .flatMap(({ scope, session }) =>
      session.queue?.length
        ? [
            {
              ...scope,
              queue: session.queue.toSorted(compareChatQueueOrder),
            },
          ]
        : [],
    )
    .toSorted(
      (left, right) =>
        (left.queue[0]?.createdAt ?? Number.MAX_SAFE_INTEGER) -
          (right.queue[0]?.createdAt ?? Number.MAX_SAFE_INTEGER) ||
        left.sessionKey.localeCompare(right.sessionKey),
    );
  return { status: "ready", outboxes };
}

export function listStoredChatOutboxes(state: ChatComposerScope): StoredChatOutbox[] {
  const result = listStoredChatOutboxesResult(state);
  return result.status === "ready" ? result.outboxes : [];
}

export function readStoredChatOutboxResult(
  state: ChatComposerScope,
  scope: StoredChatOutboxScope,
): { status: "ready"; outbox: StoredChatOutbox | undefined } | { status: "unavailable" } {
  // Mutation callers must distinguish an unreadable store from an absent queue.
  const result = listStoredChatOutboxesResult(state);
  return result.status === "unavailable"
    ? result
    : {
        status: "ready",
        outbox: result.outboxes.find(
          (outbox) => storedChatOutboxScopeKey(outbox) === storedChatOutboxScopeKey(scope),
        ),
      };
}

export function readStoredChatOutbox(
  state: ChatComposerScope,
  scope: StoredChatOutboxScope,
): StoredChatOutbox | undefined {
  const result = readStoredChatOutboxResult(state, scope);
  return result.status === "ready" ? result.outbox : undefined;
}

function summarizeStoredChatOutboxes(
  state: ChatComposerScope,
  durablePresence?: ReadonlyMap<string, DurableChatDraftPresence>,
) {
  const idsByScope = new Map<string, { all: Set<string>; attention: Set<string> }>();
  const drafts = new Map<string, DurableChatDraftPresence>();
  const scopes = new Map<string, StoredChatOutboxScope>();
  const attentionOwner = chatOutboxAttentionOwners.get(outboxOwnerKey(state));
  for (const { scopeKey: key, scope, session } of listStoredComposerRows(state).rows) {
    const scopeKey = storedChatOutboxScopeKey(scope);
    scopes.set(scopeKey, scope);
    if (
      !isIncognitoSessionKey(scope.sessionKey) &&
      (key.startsWith(CHAT_DRAFT_PREFIX) || !needsSeparateDraftKey(scope.sessionKey))
    ) {
      drafts.set(scopeKey, {
        revision: session.draftRevision ?? 0,
        active: hasStoredComposerDraftInput(session),
      });
    }
    const ids = idsByScope.get(scopeKey) ?? {
      all: new Set<string>(),
      attention: new Set<string>(),
    };
    for (const item of session.queue ?? []) {
      if (!item.pendingRunId) {
        ids.all.add(item.id);
        if (
          attentionOwner
            ? attentionOwner.needsReview(scope, item)
            : storedChatOutboxItemNeedsReview(item)
        ) {
          ids.attention.add(item.id);
        }
      }
    }
    if (ids.all.size) {
      idsByScope.set(scopeKey, ids);
    }
  }
  for (const [key, durable] of durablePresence ?? []) {
    const scope = parseStoredChatOutboxScope(key);
    if (!scope || isIncognitoSessionKey(scope.sessionKey)) {
      continue;
    }
    const scopeKey = storedChatOutboxScopeKey(scope);
    if (durable.revision >= (drafts.get(scopeKey)?.revision ?? 0)) {
      drafts.set(scopeKey, durable);
      scopes.set(scopeKey, scope);
    }
  }
  const attentionCount = (scopeKey: string) => idsByScope.get(scopeKey)?.attention.size ?? 0;
  const total = [...idsByScope.values()].reduce((count, ids) => count + ids.all.size, 0);
  const markedSessionKeys = new Set(
    [...scopes]
      .filter(([scopeKey]) => drafts.get(scopeKey)?.active || attentionCount(scopeKey) > 0)
      .map(([, scope]) => scope.sessionKey),
  );
  // The sidebar asks once per row on every projection; resolve each key once per summary.
  // Lifetime: this summary's. It fills only past the no-draft/no-attention shortcuts below,
  // holds at most the session keys the sidebar asked about since the last outbox, draft or
  // connection change, is pruned to the roster when its membership changes
  // (retainSessions), and is dropped with the summary on the next such change.
  const scopeKeys = new Map<string, { outbox: string; draft: string }>();
  const sessionScopeKeys = (sessionKey: string) => {
    let keys = scopeKeys.get(sessionKey);
    if (!keys) {
      const identity = resolveStoredUiConversationIdentity(state, sessionKey);
      const outbox = markedSessionKeys.has(identity.sessionKey)
        ? storedChatOutboxScopeKey(identity)
        : "";
      const draft = needsSeparateDraftKey(identity.sessionKey)
        ? storedChatOutboxScopeKey(resolveUiConversationIdentity(state, sessionKey))
        : outbox;
      keys = { outbox, draft };
      scopeKeys.set(sessionKey, keys);
    }
    return keys;
  };
  const hasActiveDraft = [...drafts.values()].some((draft) => draft.active);
  const hasAttention = [...idsByScope.values()].some((ids) => ids.attention.size > 0);
  return {
    signature: JSON.stringify([
      total,
      [...drafts].flatMap(([scopeKey, draft]) => (draft.active ? [scopeKey] : [])).toSorted(),
      [...idsByScope]
        .filter(([, ids]) => ids.attention.size)
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([scopeKey, ids]) => [scopeKey, [...ids.attention].toSorted()]),
    ]),
    summary: {
      total,
      sessions: [...scopes.entries()]
        .filter(([key]) => drafts.get(key)?.active || attentionCount(key) > 0)
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([key, scope]): StoredSidebarSessionFacts => ({
          sessionKey: scope.sessionKey,
          agentId: scope.agentId,
          hasComposerDraft: Boolean(drafts.get(key)?.active),
          outboxAttentionCount: attentionCount(key),
        })),
      attentionCountForSession: (sessionKey: string) =>
        hasAttention ? attentionCount(sessionScopeKeys(sessionKey).outbox) : 0,
      hasSessionDraft: (sessionKey: string) =>
        hasActiveDraft && Boolean(drafts.get(sessionScopeKeys(sessionKey).draft)?.active),
      retainSessions: (sessionKeys: ReadonlySet<string>) => {
        for (const sessionKey of scopeKeys.keys()) {
          if (!sessionKeys.has(sessionKey)) {
            scopeKeys.delete(sessionKey);
          }
        }
      },
    },
  };
}
