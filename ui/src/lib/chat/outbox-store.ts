import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isIncognitoSessionKey } from "../../../../src/shared/incognito-session-key.js";
import { notifyListeners } from "../../../../src/shared/listeners.js";
import type { GatewayHelloOk } from "../../api/gateway.ts";
import { readOfflineStorageScope, type OfflineStorageClient } from "../../app/boot-record.ts";
import { getSafeSessionStorage } from "../../local-storage.ts";
import { listen } from "../reactive/listener.ts";
import {
  normalizeAgentId,
  parseAgentSessionKey,
  hasUiSessionDefaults,
  resolveUiConversationIdentity,
} from "../sessions/session-key.ts";
import type { ChatQueueItem } from "./chat-types.ts";
import {
  MAX_STORED_QUEUE_ITEMS,
  MAX_STORED_SESSIONS,
  normalizeStoredSession,
  type StoredComposerRecovery,
  type StoredComposerSession,
  type StoredComposerState,
} from "./outbox-store-codec.ts";
import { observeDraftRevision, rememberDraftRevision } from "./outbox-store-draft-state.ts";
import { retireRemovedOutboxPayloads } from "./outbox-store-payload-retirement.ts";
import {
  storedChatOutboxScopeKey,
  UNRESOLVED_GLOBAL_AGENT_SCOPE,
  type ComposerStorageTarget,
  type StoredChatOutboxScope,
} from "./outbox-store-scope.ts";

export type { StoredComposerRecovery, StoredComposerState } from "./outbox-store-codec.ts";
export { storedChatOutboxScopeKey } from "./outbox-store-scope.ts";

const LEGACY_STORAGE_KEY_PREFIX = "openclaw.control.chatComposer.v1:";
const PREVIOUS_STORAGE_KEY_PREFIX = "openclaw.control.chatComposer.v2:";
const BLOB_STORAGE_KEY_PREFIX = "openclaw.control.chatComposer.v3:";
const STORAGE_KEY_PREFIX = "openclaw.control.chatComposer.v4:";
const storedChatOutboxChangeListeners = new Set<() => void>();
let stopStorageChanges: (() => void) | undefined;

export type ChatComposerScope = {
  client?: OfflineStorageClient | null;
  connected?: boolean;
  selectedChatSessionIncognito?: boolean;
  settings?: { gatewayUrl?: string | null };
  assistantAgentId?: string | null;
  agentsList?: { defaultId?: string | null; mainKey?: string | null; scope?: string | null } | null;
  hello?: Pick<GatewayHelloOk, "snapshot"> | null;
};

/** Sidebar draft presence for a tab row; attachments exist only in durable drafts. */
export function hasStoredComposerDraftInput(session: {
  draft?: string;
  goalMode?: unknown;
  replyTarget?: unknown;
}): boolean {
  return Boolean(session.draft || session.goalMode || session.replyTarget);
}

/** Content-only edits stay silent so projection subscribers cannot re-persist a stale pane. */
export function notifyDraftPresence(
  before: Parameters<typeof hasStoredComposerDraftInput>[0],
  after: Parameters<typeof hasStoredComposerDraftInput>[0],
): void {
  if (hasStoredComposerDraftInput(before) !== hasStoredComposerDraftInput(after)) {
    notifyStoredChatOutboxChanges();
  }
}

export function clearStoredComposerDraftInput(session: {
  draft?: unknown;
  draftMentions?: unknown;
  draftAttachmentVersion?: unknown;
  goalMode?: unknown;
  replyTarget?: unknown;
}): boolean {
  if (
    !session.draft &&
    !session.draftMentions &&
    session.draftAttachmentVersion === undefined &&
    !session.goalMode &&
    !session.replyTarget
  ) {
    return false;
  }
  delete session.draft;
  delete session.draftMentions;
  delete session.draftAttachmentVersion;
  delete session.goalMode;
  delete session.replyTarget;
  return true;
}

function retireStoredIncognitoDrafts(store: StoredComposerState): boolean {
  let changed = false;
  const rows = [
    ...Object.entries(store.sessions),
    ...Object.values(store.recovery).map((entry) => [entry.sourceScopeKey, entry.session] as const),
  ];
  for (const [key, session] of rows) {
    if (isIncognitoSessionKey(parseStoredChatOutboxScope(key)?.sessionKey)) {
      changed = clearStoredComposerDraftInput(session) || changed;
    }
  }
  return changed;
}

// Keep the original recovery bound; excess whole legacy sources remain available.
const MAX_RECOVERY_ROWS = 80;

function retireEmptyComposerRecovery(store: StoredComposerState): void {
  for (const [key, { session }] of Object.entries(store.recovery)) {
    if (
      !hasStoredComposerDraftInput(session) &&
      !session.queue?.length &&
      session.draftRevision !== undefined
    ) {
      // Draft writers consult sessions, not recovery snapshots. Keep those
      // canonical clear fences and legacyReceipts (which prevent source replay),
      // but retire empty recovery copies before they consume the bounded budget.
      delete store.recovery[key];
    }
  }
}
const pendingLegacyTransfers = new WeakMap<
  StoredComposerState,
  Array<{ key: string; raw: string }>
>();
// Projection reads share one normalized snapshot until a canonical write or
// browser storage event invalidates it; mutation paths still reread for CAS.
const projectedStoreByStorage = new WeakMap<Storage, Map<string, StoredComposerState>>();
export function subscribeStoredChatOutboxChanges(listener: () => void): () => void {
  storedChatOutboxChangeListeners.add(listener);
  if (!stopStorageChanges && typeof window !== "undefined") {
    stopStorageChanges = listen(window, "storage", handleStoredChatOutboxStorageChange);
  }
  return () => {
    storedChatOutboxChangeListeners.delete(listener);
    if (storedChatOutboxChangeListeners.size === 0) {
      stopStorageChanges?.();
      stopStorageChanges = undefined;
    }
  };
}

export function notifyStoredChatOutboxChanges(): void {
  notifyListeners(storedChatOutboxChangeListeners, undefined, (error) =>
    console.error("[openclaw] stored chat outbox listener failed", error),
  );
}

function handleStoredChatOutboxStorageChange(event: StorageEvent): void {
  if (
    (event.key === null && event.storageArea) ||
    event.key?.startsWith(STORAGE_KEY_PREFIX) ||
    event.key?.startsWith(LEGACY_STORAGE_KEY_PREFIX) ||
    event.key?.startsWith(PREVIOUS_STORAGE_KEY_PREFIX) ||
    event.key?.startsWith(BLOB_STORAGE_KEY_PREFIX)
  ) {
    if (event.storageArea) {
      projectedStoreByStorage.get(event.storageArea)?.clear();
    }
    notifyStoredChatOutboxChanges();
  }
}

export function storageTargetForGateway(
  gatewayUrl: string | null | undefined,
  recoveryScope?: string,
): ComposerStorageTarget {
  const gatewayOwner = gatewayUrl?.trim() || "default";
  const encodedOwner = encodeURIComponent(gatewayOwner);
  return {
    key: `${STORAGE_KEY_PREFIX}${encodedOwner}${recoveryScope ? `:account:${encodeURIComponent(recoveryScope)}` : ""}`,
    unscopedKey: `${STORAGE_KEY_PREFIX}${encodedOwner}`,
    recoveryScope,
    legacyKey: `${LEGACY_STORAGE_KEY_PREFIX}${encodedOwner.slice(0, 240)}`,
    previousKey: `${PREVIOUS_STORAGE_KEY_PREFIX}${encodedOwner}`,
    blobKey: `${BLOB_STORAGE_KEY_PREFIX}${encodedOwner}`,
    gatewayOwner,
    // Shipped v1 keys omitted the owner and truncated its encoded value. A
    // truncated row cannot prove which same-prefix gateway owns its outbox.
    legacyOwnerIsUnambiguous: encodedOwner.length < 240,
  };
}

export function storageTargetForComposer(state: ChatComposerScope): ComposerStorageTarget {
  const owner = readOfflineStorageScope(state);
  return {
    ...storageTargetForGateway(state.settings?.gatewayUrl, owner),
    unavailable: Boolean(state.client && !owner),
  };
}

export function parseStoredChatOutboxScope(key: string): StoredChatOutboxScope | null {
  const separator = "\u0000agent:";
  const index = key.lastIndexOf(separator);
  if (index < 1) {
    return null;
  }
  const sessionKey = key.slice(0, index);
  const agentScope = key.slice(index + separator.length);
  const parsedAgentId = parseAgentSessionKey(sessionKey)?.agentId;
  if (parsedAgentId && normalizeAgentId(agentScope) !== normalizeAgentId(parsedAgentId)) {
    return null;
  }
  const agentId =
    parsedAgentId ??
    (sessionKey === "global" && agentScope !== UNRESOLVED_GLOBAL_AGENT_SCOPE
      ? agentScope
      : undefined);
  return { sessionKey, ...(agentId ? { agentId: normalizeAgentId(agentId) } : {}) };
}

// Only admissions made before defaults arrived can move after reconnect. Stored
// canonical identities never get reinterpreted by a later config or selection.
export function resolvePendingComposerSessions(
  store: StoredComposerState,
  state: ChatComposerScope,
): boolean {
  let migrated = false;
  for (const [key, pending] of Object.entries(store.sessions)) {
    if (!pending.awaitingDefaults || !hasUiSessionDefaults(state)) {
      continue;
    }
    const source = parseStoredChatOutboxScope(key);
    if (!source) {
      continue;
    }
    const resolved = resolveUiConversationIdentity(state, source.sessionKey, source.agentId);
    const nextKey = storedChatOutboxScopeKey(resolved);
    const { awaitingDefaults: _, ...session } = pending;
    const destination = store.sessions[nextKey];
    if (nextKey !== key && destination) {
      const existingIds = new Set(destination.queue?.map((item) => item.id));
      const conflict = session.queue?.some((item) => existingIds.has(item.id));
      const sourceNewer = (session.draftRevision ?? 0) > (destination.draftRevision ?? 0);
      if (conflict || (hasStoredComposerDraftInput(session) && !sourceNewer)) {
        holdComposerRecovery(store, `pending:${key}`, 4, key, session);
      } else {
        const draftOwner = sourceNewer ? session : destination;
        store.sessions[nextKey] = {
          ...draftOwner,
          queue: [
            ...(destination.queue ?? []),
            ...(session.queue ?? []).map((item) => applyStoredChatOutboxScope(item, resolved)),
          ],
          updatedAt: Math.max(session.updatedAt, destination.updatedAt),
        };
      }
    } else {
      store.sessions[nextKey] = {
        ...session,
        ...(session.queue
          ? { queue: session.queue.map((item) => applyStoredChatOutboxScope(item, resolved)) }
          : {}),
      };
    }
    if (nextKey !== key) {
      delete store.sessions[key];
    }
    migrated = true;
  }
  return migrated;
}

export function captureChatOutboxAdmission(
  state: ChatComposerScope,
  sessionKey: string,
  agentId?: string,
) {
  return {
    owner: readOfflineStorageScope(state),
    gatewayOwner: storageTargetForGateway(state.settings?.gatewayUrl).gatewayOwner,
    scope: resolveUiConversationIdentity(state, sessionKey, agentId),
    awaitingDefaults: !hasUiSessionDefaults(state),
  };
}

/** Logical client ownership plus this key fences a retained delivery's display. */
export function chatOutboxDeliveryKey(
  host: ChatComposerScope,
  scope: StoredChatOutboxScope,
  runId = "",
): string {
  return (
    JSON.stringify([
      host.settings?.gatewayUrl,
      host.client?.recoveryScope,
      storedChatOutboxScopeKey(scope),
    ]) + runId
  );
}

function holdComposerRecovery(
  store: StoredComposerState,
  id: string,
  sourceVersion: StoredComposerRecovery["sourceVersion"],
  sourceScopeKey: string,
  session: StoredComposerSession,
): void {
  const { queue, ...draft } = session;
  const groups = new Map<string | undefined, ChatQueueItem[]>();
  if (hasStoredComposerDraftInput(draft)) {
    groups.set(undefined, []);
  }
  for (const item of queue ?? []) {
    const owner = item.attachmentPayload?.recoveryScope;
    const rows = groups.get(owner) ?? [];
    rows.push(item);
    groups.set(owner, rows);
  }
  for (const [owner, rows] of groups) {
    store.recovery[`${id}:${JSON.stringify(owner ?? null)}`] = {
      sourceVersion,
      sourceScopeKey,
      session: {
        ...(owner === undefined
          ? draft
          : { updatedAt: session.updatedAt, draftRevision: session.draftRevision }),
        ...(rows.length ? { queue: rows } : {}),
      },
    };
  }
}

function migrateComposerRow(
  store: StoredComposerState,
  version: 1 | 2 | 3,
  sourceScopeKey: string,
  session: StoredComposerSession,
  scope: StoredChatOutboxScope | null,
  receipt: string,
): void {
  const key = scope ? storedChatOutboxScopeKey(scope) : sourceScopeKey;
  const conflictingItems = session.queue?.some(
    (item) =>
      (item.sessionKey && item.sessionKey !== scope?.sessionKey) ||
      (item.agentId && item.agentId !== scope?.agentId),
  );
  if (
    scope &&
    !conflictingItems &&
    !store.sessions[key] &&
    Object.keys(store.sessions).length < MAX_STORED_SESSIONS
  ) {
    store.sessions[key] = {
      ...session,
      ...(session.queue ? { queue: session.queue.map((item) => ({ ...item, ...scope })) } : {}),
    };
  } else {
    holdComposerRecovery(
      store,
      `${version}:${receipt}:${sourceScopeKey}`,
      version,
      sourceScopeKey,
      session,
    );
  }
}

export function readStoredOutboxStore(
  storage: Storage,
  target: ComposerStorageTarget,
): StoredComposerState {
  if (target.unavailable) {
    throw new Error("Offline account recovery is unavailable");
  }
  const raw = storage.getItem(target.key);
  const store: StoredComposerState = raw
    ? JSON.parse(raw)
    : {
        version: 4,
        gatewayOwner: target.gatewayOwner,
        sessions: {},
        recovery: {},
      };
  if (raw) {
    if (
      store.version !== 4 ||
      store.gatewayOwner !== target.gatewayOwner ||
      !store.sessions ||
      !store.recovery
    ) {
      throw new Error("Chat outbox owner or version mismatch");
    }
    for (const [key, value] of Object.entries(store.sessions)) {
      const session = normalizeStoredSession(value);
      if (!session) {
        throw new Error("Invalid chat outbox record");
      }
      store.sessions[key] = session;
      observeDraftRevision(session.draftRevision);
      rememberDraftRevision(storage, target.key, key, session.draftRevision);
    }
    if (isRecord(store.retiredFailureRuns)) {
      store.retiredFailureRuns = retainOutboxFailureRetirements(store.retiredFailureRuns);
    } else {
      delete store.retiredFailureRuns;
    }
  }
  if (target.recoveryScope) {
    return store;
  }
  const sources: Array<{ key: string; raw: string }> = [];
  for (const [key, version] of [
    [target.blobKey, 3],
    [target.previousKey, 2],
    ...(target.legacyOwnerIsUnambiguous ? [[target.legacyKey, 1] as const] : []),
  ] as const) {
    const legacyRaw = storage.getItem(key);
    if (!legacyRaw) {
      if (legacyRaw === "") {
        sources.push({ key, raw: legacyRaw });
      }
      continue;
    }
    const receipt = bytesToHex(sha256(new TextEncoder().encode(legacyRaw)));
    if (store.legacyReceipts?.[version] === receipt) {
      sources.push({ key, raw: legacyRaw });
      continue;
    }
    const legacy = JSON.parse(legacyRaw) as {
      version: number;
      gatewayOwner?: string;
      mainAlias?: { key?: string };
      sessions: Record<string, unknown>;
    };
    if (
      legacy.version !== version ||
      (version !== 1 && legacy.gatewayOwner !== target.gatewayOwner) ||
      !legacy.sessions
    ) {
      throw new Error("Chat outbox legacy owner or version mismatch");
    }
    const previousSessions = { ...store.sessions };
    const previousRecovery = { ...store.recovery };
    let retiredLegacyDrafts = false;
    for (const [sourceScopeKey, value] of Object.entries(legacy.sessions)) {
      const session = normalizeStoredSession(value);
      const removed =
        isRecord(value) && Array.isArray(value.removedQueueItemIds)
          ? value.removedQueueItemIds
          : [];
      const sourceQueue =
        isRecord(value) && Array.isArray(value.queue)
          ? value.queue.filter((item) => !isRecord(item) || !removed.includes(item.id))
          : [];
      if (!session || sourceQueue.length !== (session.queue?.length ?? 0)) {
        // Do not acknowledge a partial migration or discard unreadable source bytes.
        throw new Error("Invalid legacy chat outbox record");
      }
      const scope = parseStoredChatOutboxScope(sourceScopeKey);
      if (isRecord(value) && isIncognitoSessionKey(scope?.sessionKey)) {
        retiredLegacyDrafts = clearStoredComposerDraftInput(value) || retiredLegacyDrafts;
        clearStoredComposerDraftInput(session);
        if (!normalizeStoredSession(value)) {
          delete legacy.sessions[sourceScopeKey];
        }
      }
      const identifiable =
        scope &&
        (parseAgentSessionKey(scope.sessionKey) ||
          (version === 1 && scope.sessionKey === "global" && scope.agentId) ||
          (scope.sessionKey !== "global" &&
            scope.sessionKey !== "main" &&
            scope.sessionKey !== legacy.mainAlias?.key));
      // Some pre-consolidation items still carry an independent qualified target.
      // Move those items by their own identity; the bucket's draft remains ambiguous.
      if (!raw && version !== 1 && scope?.sessionKey === "global") {
        const identified = new Map<string, ChatQueueItem[]>();
        session.queue = session.queue?.filter((item) => {
          const parsed = parseAgentSessionKey(item.sessionKey);
          if (!parsed || (item.agentId && item.agentId !== parsed.agentId)) {
            return true;
          }
          const identifiedKey = storedChatOutboxScopeKey({
            sessionKey: item.sessionKey!,
            agentId: parsed.agentId,
          });
          if (
            !identified.has(identifiedKey) &&
            Object.keys(store.sessions).length + identified.size >= MAX_STORED_SESSIONS
          ) {
            return true;
          }
          const rows = identified.get(identifiedKey) ?? [];
          rows.push(item);
          identified.set(identifiedKey, rows);
          return false;
        });
        for (const [identifiedKey, queue] of identified) {
          migrateComposerRow(
            store,
            version,
            `${sourceScopeKey}:${identifiedKey}`,
            { queue, updatedAt: session.updatedAt },
            parseStoredChatOutboxScope(identifiedKey),
            receipt,
          );
        }
      }
      if (
        hasStoredComposerDraftInput(session) ||
        session.draftRevision !== undefined ||
        session.queue?.length
      ) {
        // A later legacy writer may have already sent an earlier copy. Never
        // auto-replay a downgraded writer's snapshot over current browser state.
        migrateComposerRow(
          store,
          version,
          sourceScopeKey,
          session,
          !raw && identifiable ? scope : null,
          receipt,
        );
      }
    }
    retireEmptyComposerRecovery(store);
    if (Object.keys(store.recovery).length > MAX_RECOVERY_ROWS) {
      // Keep existing recovery usable while the next whole source waits for space.
      store.sessions = previousSessions;
      store.recovery = previousRecovery;
      store.recoveryBlocked = true;
      if (retiredLegacyDrafts && storage.getItem(key) === legacyRaw) {
        try {
          // The whole source validated. Preserve queue bytes and unknown fields;
          // no receipt acknowledges these deferred bytes until migration succeeds.
          storage.setItem(key, JSON.stringify(legacy));
        } catch {
          // Storage failures must not hide the existing recovery queue.
        }
      }
      continue;
    }
    store.legacyReceipts = { ...store.legacyReceipts, [version]: receipt };
    sources.push({ key, raw: legacyRaw });
  }
  const retiredPrivateDrafts = retireStoredIncognitoDrafts(store);
  if (sources.length || retiredPrivateDrafts) {
    if (sources.length) {
      pendingLegacyTransfers.set(store, sources);
    }
    try {
      writeStoredOutboxStore(storage, target, store);
    } catch {
      // The complete source remains readable; no queued entry is lost to quota.
    }
  }
  return store;
}

export function readProjectedOutboxStore(
  storage: Storage,
  target: ComposerStorageTarget,
): StoredComposerState {
  if (target.unavailable) {
    throw new Error("Offline account recovery is unavailable");
  }
  const byKey = projectedStoreByStorage.get(storage);
  const cached = byKey?.get(target.key);
  if (cached) {
    return cached;
  }
  const store = readStoredOutboxStore(storage, target);
  const nextByKey = byKey ?? new Map();
  nextByKey.set(target.key, store);
  projectedStoreByStorage.set(storage, nextByKey);
  return store;
}

function retainOutboxFailureRetirements(retirements: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(retirements)
      .flatMap(([key, value]) => {
        if (!parseStoredChatOutboxScope(key) || !Array.isArray(value)) {
          return [];
        }
        const runIds = value
          .filter((runId): runId is string => typeof runId === "string" && runId.trim().length > 0)
          .slice(-MAX_STORED_QUEUE_ITEMS);
        return runIds.length ? [[key, runIds] as const] : [];
      })
      .slice(-MAX_STORED_SESSIONS),
  );
}

export function readRetiredOutboxFailureRuns(
  state: ChatComposerScope,
  scope: StoredChatOutboxScope,
): readonly string[] {
  const storage = getSafeSessionStorage();
  if (storage) {
    try {
      const store = readProjectedOutboxStore(storage, storageTargetForComposer(state));
      return store.retiredFailureRuns?.[storedChatOutboxScopeKey(scope)] ?? [];
    } catch {
      return [];
    }
  }
  return [];
}

export function writeStoredOutboxStore(
  storage: Storage,
  target: ComposerStorageTarget,
  store: StoredComposerState,
  options: { requiredSessionKey?: string; beforeCommit?: () => void } = {},
): void {
  if (target.unavailable) {
    throw new Error("Offline account recovery is unavailable");
  }
  // Queue and recovery mutations share this owner: none may carry a legacy
  // private draft forward alongside the separately retained submitted message.
  retireStoredIncognitoDrafts(store);
  retireEmptyComposerRecovery(store);
  const previous = storage.getItem(target.key);
  projectedStoreByStorage.get(storage)?.delete(target.key);
  if (Object.keys(store.recovery).length > MAX_RECOVERY_ROWS) {
    throw new Error("Chat outbox recovery limit reached; legacy source retained");
  }
  const entries = Object.entries(store.sessions);
  const outboxes = entries.filter(([, session]) => session.queue?.length);
  if (outboxes.length > MAX_STORED_SESSIONS) {
    throw new Error("Chat outbox session limit reached");
  }
  const drafts = entries.filter(([, session]) => !session.queue?.length);
  const unresolvedGlobalKey = `global\u0000agent:${UNRESOLVED_GLOBAL_AGENT_SCOPE}`;
  const byNewest = (a: (typeof entries)[number], b: (typeof entries)[number]) =>
    Number(b[1].awaitingDefaults === true && !parseAgentSessionKey(b[0])) -
      Number(a[1].awaitingDefaults === true && !parseAgentSessionKey(a[0])) ||
    b[1].updatedAt - a[1].updatedAt ||
    (b[1].draftRevision ?? 0) - (a[1].draftRevision ?? 0) ||
    a[0].localeCompare(b[0]);
  const unresolvedDraft = drafts.find(([sessionKey]) => sessionKey === unresolvedGlobalKey);
  // Preserve bounded clear fences alongside queued sessions: otherwise an
  // unknown main alias can resurrect an older draft when defaults reconnect.
  const protectedDrafts = [
    ...(unresolvedDraft ? [unresolvedDraft] : []),
    ...drafts
      .filter(
        ([sessionKey, session]) =>
          sessionKey !== unresolvedGlobalKey &&
          !hasStoredComposerDraftInput(session) &&
          session.draftRevision !== undefined,
      )
      .toSorted(byNewest),
  ].slice(0, MAX_STORED_SESSIONS);
  const retained = [
    ...[
      ...outboxes.toSorted(byNewest),
      ...drafts
        .filter(
          ([sessionKey, session]) =>
            sessionKey !== unresolvedGlobalKey && hasStoredComposerDraftInput(session),
        )
        .toSorted(byNewest),
    ].slice(0, MAX_STORED_SESSIONS),
    ...protectedDrafts,
  ];
  // A recovery move consumes its remaining source. Unlike an ordinary bounded
  // cache write, it must retain both that destination and every existing input.
  if (options.requiredSessionKey !== undefined) {
    const retainedKeys = new Set(retained.map(([key]) => key));
    if (
      !retainedKeys.has(options.requiredSessionKey) ||
      entries.some(
        ([key, session]) =>
          (session.queue?.length || hasStoredComposerDraftInput(session)) && !retainedKeys.has(key),
      )
    ) {
      throw new Error("Required chat outbox destination exceeds retention; source retained");
    }
  }
  const retiredFailureRuns = retainOutboxFailureRetirements(store.retiredFailureRuns ?? {});
  const hasRetiredFailureRuns = Object.keys(retiredFailureRuns).length > 0;
  if (
    retained.length === 0 &&
    !hasRetiredFailureRuns &&
    Object.keys(store.recovery).length === 0 &&
    !pendingLegacyTransfers.has(store) &&
    !store.legacyReceipts
  ) {
    options.beforeCommit?.();
    storage.removeItem(target.key);
    retireRemovedOutboxPayloads(storage, target, previous, null);
    return;
  }
  if (pendingLegacyTransfers.has(store) && retained.length < entries.length) {
    throw new Error("Chat outbox migration exceeds retention; source retained");
  }
  const retainedStore: StoredComposerState = {
    version: 4,
    gatewayOwner: target.gatewayOwner,
    sessions: Object.fromEntries(retained),
    recovery: store.recovery,
    ...(hasRetiredFailureRuns ? { retiredFailureRuns } : {}),
    ...(store.legacyReceipts ? { legacyReceipts: store.legacyReceipts } : {}),
  };
  const payload = JSON.stringify(retainedStore);
  // Native Storage throws on failure; retire legacy sources only after this write succeeds.
  options.beforeCommit?.();
  storage.setItem(target.key, payload);
  for (const source of pendingLegacyTransfers.get(store) ?? []) {
    if (storage.getItem(source.key) === source.raw) {
      try {
        storage.removeItem(source.key);
      } catch {
        // The verified receipt fences this exact source even if deletion fails.
      }
      try {
        if (storage.getItem(source.key) === source.raw) {
          // All rows already committed above. An empty legacy value is also
          // absent to readers, so failed deletion need not retain private input.
          storage.setItem(source.key, "");
        }
      } catch {
        // Keep the receipt if storage cannot retire the acknowledged bytes.
      }
    }
  }
  pendingLegacyTransfers.delete(store);
  retireRemovedOutboxPayloads(storage, target, previous, retainedStore);
}

export function applyStoredChatOutboxScope(
  item: ChatQueueItem,
  scope: StoredChatOutboxScope,
): ChatQueueItem {
  const { agentId: _agentId, ...withoutAgentId } = item;
  const agentId = scope.agentId ?? parseAgentSessionKey(scope.sessionKey)?.agentId;
  return {
    ...withoutAgentId,
    sessionKey: scope.sessionKey,
    ...(agentId ? { agentId } : {}),
  };
}
