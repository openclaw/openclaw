import { isIncognitoSessionKey } from "../../../../src/shared/incognito-session-key.js";
import { notifyListeners } from "../../../../src/shared/listeners.js";
import { getSafeSessionStorage } from "../../local-storage.ts";
import { resolveStoredUiConversationIdentity } from "../sessions/session-key.ts";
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
import { outboxPayloadMatchesOwner } from "./outbox-store-scope.ts";
import type { StoredChatOutboxScope } from "./outbox-store-scope.ts";
import {
  deferPendingOutboxMove,
  hasStoredComposerDraftInput,
  isOutboxQuotaError,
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
      const { gatewayOwner, recoveryScope } = storageTargetForComposer(state);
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

type ComposerRow = {
  scope: StoredChatOutboxScope;
  session: StoredComposerSession;
  blocked?: ChatQueueItem[];
};

function listStoredComposerRows(state: ChatComposerScope): {
  available: boolean;
  rows: ComposerRow[];
} {
  const storage = getSafeSessionStorage();
  if (!storage) {
    return { available: false, rows: [] };
  }
  try {
    const target = storageTargetForComposer(state);
    const committed = readProjectedOutboxStore(storage, target, state);
    let store = { ...committed };
    if (resolvePendingComposerSessions(store, state)) {
      // A projected destination is usable only after its storage move commits.
      try {
        writeStoredOutboxStore(storage, target, store);
      } catch (error) {
        store = { ...committed, recoveryBlocked: true };
        if (isOutboxQuotaError(error) && deferPendingOutboxMove(storage, target.key, store)) {
          return listStoredComposerRows(state);
        }
      }
    }
    const rows = Object.entries(store.sessions).flatMap(([key, session]) => {
      const scope = parseStoredChatOutboxScope(key);
      if (!scope) {
        return [];
      }
      const queue = session.queue?.filter((item) => outboxPayloadMatchesOwner(state, item));
      const blocked = session.awaitingDefaults && store.recoveryBlocked ? queue : undefined;
      return [{ scope, session: { ...session, queue: blocked ? [] : queue }, blocked }];
    });
    return { available: true, rows };
  } catch {
    return { available: false, rows: [] };
  }
}

function visibleOutbox({ scope, session }: ComposerRow) {
  return session.queue?.length
    ? { ...scope, queue: session.queue.toSorted(compareChatQueueOrder) }
    : undefined;
}

export function listStoredChatOutboxesResult(
  state: ChatComposerScope,
): { status: "ready"; outboxes: StoredChatOutbox[] } | { status: "unavailable" } {
  const result = listStoredComposerRows(state);
  if (!result.available) {
    return { status: "unavailable" };
  }
  const outboxes = result.rows
    .flatMap((row) => visibleOutbox(row) ?? [])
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
  runId?: string,
): { status: "ready"; outbox: StoredChatOutbox | undefined } | { status: "unavailable" } {
  // Mutation callers must distinguish an unreadable store from an absent queue.
  const { available, rows } = listStoredComposerRows(state);
  const key = storedChatOutboxScopeKey(scope);
  const row = rows.find((entry) => storedChatOutboxScopeKey(entry.scope) === key);
  const outbox = row && visibleOutbox(row);
  const matches = (queue?: ChatQueueItem[]) =>
    runId ? queue?.some((item) => item.sendRunId === runId) : queue?.length;
  if (matches(outbox?.queue)) {
    return { status: "ready", outbox };
  }
  const scopeBlocked =
    matches(row?.blocked) ||
    rows.some(
      ({ blocked, scope: source }) =>
        matches(blocked) &&
        storedChatOutboxScopeKey(
          resolveStoredUiConversationIdentity(state, source.sessionKey, source.agentId),
        ) === key,
    );
  return !available || scopeBlocked ? { status: "unavailable" } : { status: "ready", outbox };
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
  type Row = {
    scope: StoredChatOutboxScope;
    draft?: DurableChatDraftPresence;
    all?: Set<string>;
    attention?: Set<string>;
  };
  const rows = new Map<string, Row>();
  const owner = chatOutboxAttentionOwners.get(outboxOwnerKey(state));
  for (const { scope, session } of listStoredComposerRows(state).rows) {
    const key = storedChatOutboxScopeKey(scope);
    const row: Row = rows.get(key) ?? { scope };
    rows.set(key, row);
    if (!isIncognitoSessionKey(scope.sessionKey)) {
      row.draft = {
        revision: session.draftRevision ?? 0,
        active: hasStoredComposerDraftInput(session),
      };
    }
    for (const item of session.queue ?? []) {
      if (!item.pendingRunId) {
        (row.all ??= new Set()).add(item.id);
        if (owner ? owner.needsReview(scope, item) : storedChatOutboxItemNeedsReview(item)) {
          (row.attention ??= new Set()).add(item.id);
        }
      }
    }
  }
  for (const [key, draft] of durablePresence ?? []) {
    const scope = parseStoredChatOutboxScope(key);
    const row = rows.get(key);
    if (
      scope &&
      !isIncognitoSessionKey(scope.sessionKey) &&
      draft.revision >= (row?.draft?.revision ?? 0)
    ) {
      rows.set(key, { ...row, scope, draft });
    }
  }
  let total = 0;
  const sessions: StoredSidebarSessionFacts[] = [];
  const marked: [string, boolean, string[]][] = [];
  let hasActiveDraft = false;
  let hasAttention = false;
  const markedSessionKeys = new Set<string>();
  for (const [key, { scope, draft, all, attention }] of [...rows].toSorted(([a], [b]) =>
    a.localeCompare(b),
  )) {
    total += all?.size ?? 0;
    if (!draft?.active && !attention?.size) {
      continue;
    }
    const active = Boolean(draft?.active);
    hasActiveDraft ||= active;
    hasAttention ||= Boolean(attention?.size);
    marked.push([key, active, attention ? [...attention].toSorted() : []]);
    markedSessionKeys.add(scope.sessionKey);
    sessions.push({
      ...scope,
      hasComposerDraft: active,
      outboxAttentionCount: attention?.size ?? 0,
    });
  }
  // The sidebar asks once per row on every projection; resolve each key once per summary.
  // Lifetime: this summary's. It fills only past the no-draft/no-attention shortcuts below,
  // holds at most the session keys the sidebar asked about since the last outbox, draft or
  // connection change, is pruned to the roster when its membership changes
  // (retainSessions), and is dropped with the summary on the next such change.
  const scopeKeys = new Map<string, string>();
  const sessionScopeKey = (sessionKey: string) => {
    let scopeKey = scopeKeys.get(sessionKey);
    if (scopeKey === undefined) {
      const identity = resolveStoredUiConversationIdentity(state, sessionKey);
      scopeKey = markedSessionKeys.has(identity.sessionKey)
        ? storedChatOutboxScopeKey(identity)
        : "";
      scopeKeys.set(sessionKey, scopeKey);
    }
    return scopeKey;
  };
  return {
    signature: JSON.stringify([total, marked]),
    summary: {
      total,
      sessions,
      attentionCountForSession: (sessionKey: string) =>
        hasAttention ? (rows.get(sessionScopeKey(sessionKey))?.attention?.size ?? 0) : 0,
      hasSessionDraft: (sessionKey: string) =>
        hasActiveDraft && Boolean(rows.get(sessionScopeKey(sessionKey))?.draft?.active),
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
