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
  normalizeStoredUiSessionKey,
  parseAgentSessionKey,
  hasUiSessionDefaults,
  resolveStoredUiConversationIdentity,
  resolveUiConversationIdentity,
} from "../sessions/session-key.ts";
import type { ChatQueueItem } from "./chat-types.ts";
import {
  hasValidQueuedRoutingSessionKey,
  MAX_STORED_SESSIONS,
  normalizeStoredSession,
  type StoredComposerRecovery,
  type StoredComposerSession,
  type StoredComposerState,
  type StoredFailureRetirement,
} from "./outbox-store-codec.ts";
import { observeDraftRevision, rememberDraftRevision } from "./outbox-store-draft-state.ts";
import { retireRemovedOutboxPayloads } from "./outbox-store-payload-retirement.ts";
import {
  storedChatOutboxScopeKey,
  CHAT_DRAFT_PREFIX,
  needsSeparateDraftKey,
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

export function hasStoredComposerDraftInput(session: {
  draft?: string;
  goalMode?: unknown;
  replyTarget?: unknown;
}): boolean {
  return Boolean(session.draft || session.goalMode || session.replyTarget);
}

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
  previousInput?: unknown;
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
  delete session.previousInput;
  delete session.replyTarget;
  return true;
}

function stripPrivateQueueRetirement(queue: ChatQueueItem[] | undefined, privateScope: boolean) {
  for (const item of queue ?? []) {
    if (item.supersededFailureRunId && (privateScope || isIncognitoSessionKey(item.sessionKey))) {
      delete item.supersededFailureRunId;
    }
  }
}

function retireStoredIncognitoDrafts(store: StoredComposerState): boolean {
  let changed = false;
  const rows = [
    ...Object.entries(store.sessions),
    ...Object.values(store.recovery).map((entry) => [entry.sourceScopeKey, entry.session] as const),
  ];
  for (const [key, session] of rows) {
    const privateScope = isIncognitoSessionKey(parseStoredChatOutboxScope(key)?.sessionKey);
    if (privateScope) {
      changed = clearStoredComposerDraftInput(session) || changed;
    }
    stripPrivateQueueRetirement(session.queue, privateScope);
  }
  return changed;
}

const MAX_RECOVERY_ROWS = 80;

function retireEmptyComposerRecovery(store: StoredComposerState): void {
  for (const [key, { session }] of Object.entries(store.recovery)) {
    if (
      !hasStoredComposerDraftInput(session) &&
      !session.queue?.length &&
      session.draftRevision !== undefined
    ) {
      delete store.recovery[key];
    }
  }
}
const pendingLegacyTransfers = new WeakMap<
  StoredComposerState,
  Array<{ key: string; raw: string }>
>();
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
  const sessionKey = key.slice(
    key.startsWith(CHAT_DRAFT_PREFIX) ? CHAT_DRAFT_PREFIX.length : 0,
    index,
  );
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

export function resolvePendingComposerSessions(
  store: StoredComposerState,
  state: ChatComposerScope,
): boolean {
  const next = planPendingComposerSessions(store, state);
  if (!next) {
    return false;
  }
  if (Object.keys(next.recovery).length > MAX_RECOVERY_ROWS) {
    throw new Error("Chat outbox recovery limit reached; source retained");
  }
  store.sessions = next.sessions;
  store.recovery = next.recovery;
  return true;
}

export function planPendingComposerSessions(
  store: StoredComposerState,
  state: ChatComposerScope,
): StoredComposerState | undefined {
  const pendingKeys = Object.keys(store.sessions).filter(
    (key) => store.sessions[key]?.awaitingDefaults,
  );
  if (!pendingKeys.length || !hasUiSessionDefaults(state)) {
    return undefined;
  }
  let migrated = false;
  // Planning leaves the original maps intact until the caller validates and commits the result.
  const next = { ...store, sessions: { ...store.sessions }, recovery: { ...store.recovery } };
  const holdPending = (key: string, session: StoredComposerSession) => {
    const receipt = bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(session))));
    holdComposerRecovery(next, `pending:${key}:${receipt}`, 4, key, session);
  };
  for (const key of pendingKeys) {
    // A prior merge may have updated or resolved this destination already.
    const pending = next.sessions[key];
    if (!pending?.awaitingDefaults) {
      continue;
    }
    const source = parseStoredChatOutboxScope(key);
    if (!source) {
      continue;
    }
    const resolved = resolveStoredUiConversationIdentity(state, source.sessionKey, source.agentId);
    const nextKey = storedChatOutboxScopeKey(resolved);
    const { awaitingDefaults: _, ...session } = pending;
    const rejected: ChatQueueItem[] = [];
    const originalQueue: ChatQueueItem[] = [];
    const queue: ChatQueueItem[] = [];
    for (const item of session.queue ?? []) {
      // Check the old address and newly known agent before either can overwrite provenance.
      if (
        !hasValidQueuedRoutingSessionKey(item, {
          sessionKey: source.sessionKey,
          agentId: resolved.agentId ?? source.agentId,
        })
      ) {
        if (nextKey === key) {
          originalQueue.push(item);
          queue.push(item);
        } else {
          rejected.push(item);
        }
        continue;
      }
      originalQueue.push(item);
      queue.push(
        applyStoredChatOutboxScope(
          {
            ...item,
            ...(item.routingSessionKey !== undefined
              ? {
                  routingSessionKey: resolveUiConversationIdentity(
                    state,
                    item.routingSessionKey,
                    resolved.agentId,
                  ).sessionKey,
                }
              : {}),
          },
          resolved,
        ),
      );
    }
    const accepted = { ...session, ...(session.queue ? { queue: originalQueue } : {}) };
    const rebound = { ...session, ...(session.queue ? { queue } : {}) };
    if (rejected.length) {
      // Recovery retains the rejecting scope; moving these rows can make them appear valid.
      holdPending(key, { updatedAt: session.updatedAt, queue: rejected });
    }
    const destination = next.sessions[nextKey];
    if (nextKey !== key && destination) {
      const existingIds = new Set(destination.queue?.map((item) => item.id));
      const conflict = accepted.queue?.some((item) => existingIds.has(item.id));
      const sourceNewer = (accepted.draftRevision ?? 0) > (destination.draftRevision ?? 0);
      if (conflict || (hasStoredComposerDraftInput(accepted) && !sourceNewer)) {
        holdPending(key, accepted);
      } else {
        const draftOwner = sourceNewer ? rebound : destination;
        next.sessions[nextKey] = {
          ...draftOwner,
          queue: [...(destination.queue ?? []), ...(rebound.queue ?? [])],
          updatedAt: Math.max(accepted.updatedAt, destination.updatedAt),
        };
      }
    } else {
      next.sessions[nextKey] = rebound;
    }
    if (nextKey !== key) {
      delete next.sessions[key];
    }
    migrated = true;
  }
  return migrated ? next : undefined;
}

export function captureChatOutboxAdmission(
  state: ChatComposerScope,
  sessionKey: string,
  agentId?: string,
  inlineFailureRunIds?: readonly string[],
) {
  return {
    inlineFailureRunIds,
    owner: readOfflineStorageScope(state),
    gatewayOwner: storageTargetForGateway(state.settings?.gatewayUrl).gatewayOwner,
    scope: resolveStoredUiConversationIdentity(state, sessionKey, agentId),
    awaitingDefaults: !hasUiSessionDefaults(state),
  };
}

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
    let remainingRecoveries: number | undefined;
    for (const [key, value] of Object.entries(store.sessions)) {
      const scope = parseStoredChatOutboxScope(key);
      const session = normalizeStoredSession(value, scope ?? undefined);
      if (!session) {
        throw new Error("Invalid chat outbox record");
      }
      stripPrivateQueueRetirement(session.queue, isIncognitoSessionKey(scope?.sessionKey));
      if (
        target.recoveryScope &&
        scope &&
        !key.startsWith(CHAT_DRAFT_PREFIX) &&
        needsSeparateDraftKey(scope.sessionKey) &&
        hasStoredComposerDraftInput(session)
      ) {
        if (remainingRecoveries === undefined) {
          retireEmptyComposerRecovery(store);
          remainingRecoveries = MAX_RECOVERY_ROWS - Object.keys(store.recovery).length;
        }
        if (remainingRecoveries <= 0) {
          store.recoveryBlocked = true;
        } else {
          const { queue: _, ...draft } = session;
          holdComposerRecovery(store, `draft:${key}:${session.draftRevision}`, 4, key, draft);
          remainingRecoveries--;
          if (!session.queue?.length) {
            delete store.sessions[key];
            continue;
          }
          clearStoredComposerDraftInput(session);
        }
      }
      store.sessions[key] = session;
      observeDraftRevision(session.draftRevision);
      rememberDraftRevision(storage, target.key, key, session.draftRevision);
    }
    if (isRecord(store.retiredFailureRuns)) {
      store.retiredFailureRuns = normalizeOutboxFailureRetirements(store.retiredFailureRuns);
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
      const session = normalizeStoredSession(
        value,
        parseStoredChatOutboxScope(sourceScopeKey) ?? undefined,
      );
      const removed =
        isRecord(value) && Array.isArray(value.removedQueueItemIds)
          ? value.removedQueueItemIds
          : [];
      const sourceQueue =
        isRecord(value) && Array.isArray(value.queue)
          ? value.queue.filter((item) => !isRecord(item) || !removed.includes(item.id))
          : [];
      if (!session || sourceQueue.length !== (session.queue?.length ?? 0)) {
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
      store.sessions = previousSessions;
      store.recovery = previousRecovery;
      store.recoveryBlocked = true;
      if (retiredLegacyDrafts && storage.getItem(key) === legacyRaw) {
        try {
          storage.setItem(key, JSON.stringify(legacy));
        } catch {}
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
    } catch {}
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

function normalizeOutboxFailureRetirements(retirements: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(retirements).flatMap(([key, value]) => {
      const scope = parseStoredChatOutboxScope(key);
      if (!scope || isIncognitoSessionKey(scope.sessionKey) || !Array.isArray(value)) {
        return [];
      }
      const runs = new Map<string, StoredFailureRetirement>();
      for (const entry of value) {
        if (typeof entry === "string" && entry.trim() && !runs.has(entry)) {
          runs.set(entry, entry);
        } else if (
          isRecord(entry) &&
          entry.inline === true &&
          typeof entry.runId === "string" &&
          entry.runId.trim()
        ) {
          runs.set(entry.runId, { runId: entry.runId, inline: true });
        }
      }
      return runs.size ? [[key, Array.from(runs.values())] as const] : [];
    }),
  );
}

export function readRetiredOutboxFailureRuns(
  state: ChatComposerScope,
  scope: StoredChatOutboxScope,
): readonly StoredFailureRetirement[] {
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

export function addInlineOutboxFailureRuns(
  store: StoredComposerState,
  scopeKey: string,
  runIds: Iterable<string>,
): void {
  const records = ((store.retiredFailureRuns ??= {})[scopeKey] ??= []);
  for (const runId of runIds) {
    records.push({ runId, inline: true });
  }
}

function retainActiveDrafts(
  drafts: [string, StoredComposerSession][],
  sessions: StoredComposerState["sessions"],
  slots: number,
  previous?: string | StoredComposerState["sessions"] | null,
) {
  if (drafts.length <= slots) {
    return drafts;
  }
  const paired = new Map<string, string>();
  const siblings = new Map<string, string>();
  for (const [key] of drafts) {
    const scope = key.startsWith(CHAT_DRAFT_PREFIX) && parseStoredChatOutboxScope(key);
    if (!scope) {
      continue;
    }
    const stored = { ...scope, sessionKey: normalizeStoredUiSessionKey(scope.sessionKey) };
    const outboxKey = storedChatOutboxScopeKey(stored);
    const queue = sessions[outboxKey]?.queue;
    if (!queue?.length || paired.has(outboxKey)) {
      continue;
    }
    if (
      queue.some(
        (item) =>
          (item.routingSessionKey ?? stored.sessionKey) === scope.sessionKey &&
          hasValidQueuedRoutingSessionKey(item, stored),
      )
    ) {
      paired.set(outboxKey, key);
    } else {
      siblings.set(key, outboxKey);
    }
  }
  if (previous && siblings.size && drafts.length > slots + paired.size) {
    const prior =
      typeof previous === "string"
        ? (JSON.parse(previous) as StoredComposerState).sessions
        : previous;
    const active = Object.values(prior).filter(
      (session) => session.queue?.length || hasStoredComposerDraftInput(session),
    );
    const coexisted = (outboxKey: string, key: string) =>
      prior[outboxKey]?.queue?.length && hasStoredComposerDraftInput(prior[key] ?? {});
    let remainingPairs = active.length - MAX_STORED_SESSIONS;
    for (const [outboxKey, key] of paired) {
      if (coexisted(outboxKey, key)) {
        remainingPairs--;
      }
    }
    for (const [key, outboxKey] of siblings) {
      if (remainingPairs <= 0) {
        break;
      }
      if (!paired.has(outboxKey) && coexisted(outboxKey, key)) {
        paired.set(outboxKey, key);
        remainingPairs--;
      }
    }
  }
  const shared = new Set(paired.values());
  let remaining = slots;
  return drafts.filter(([key]) => shared.has(key) || remaining-- > 0);
}

export function planRetainedOutboxSessions(
  sessions: StoredComposerState["sessions"],
  requiredSessionKey?: string,
  previous?: string | StoredComposerState["sessions"] | null,
) {
  const entries = Object.entries(sessions);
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
  const activeDrafts = drafts
    .filter(([key, session]) => key !== unresolvedGlobalKey && hasStoredComposerDraftInput(session))
    .toSorted(byNewest);
  const slots = MAX_STORED_SESSIONS - outboxes.length;
  const retained = [
    ...outboxes.toSorted(byNewest),
    ...retainActiveDrafts(activeDrafts, sessions, slots, previous),
    ...protectedDrafts,
  ];
  if (requiredSessionKey !== undefined) {
    const retainedKeys = new Set(retained.map(([key]) => key));
    if (
      !retainedKeys.has(requiredSessionKey) ||
      entries.some(
        ([key, session]) =>
          (session.queue?.length || hasStoredComposerDraftInput(session)) && !retainedKeys.has(key),
      )
    ) {
      return null;
    }
  }
  return retained;
}

export function writeStoredOutboxStore(
  storage: Storage,
  target: ComposerStorageTarget,
  store: StoredComposerState,
  options: {
    requiredSessionKey?: string;
    beforeCommit?: () => void;
    afterCommit?: () => void;
  } = {},
): void {
  if (target.unavailable) {
    throw new Error("Offline account recovery is unavailable");
  }
  // Invalidate before fallible reads or retirement so a failed commit cannot cache a move.
  projectedStoreByStorage.get(storage)?.delete(target.key);
  retireStoredIncognitoDrafts(store);
  retireEmptyComposerRecovery(store);
  const previous = storage.getItem(target.key);
  if (Object.keys(store.recovery).length > MAX_RECOVERY_ROWS) {
    throw new Error("Chat outbox recovery limit reached; legacy source retained");
  }
  const retained = planRetainedOutboxSessions(store.sessions, options.requiredSessionKey, previous);
  if (!retained) {
    throw new Error("Required chat outbox destination exceeds retention; source retained");
  }
  const retiredFailureRuns = normalizeOutboxFailureRetirements(store.retiredFailureRuns ?? {});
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
    options.afterCommit?.();
    retireRemovedOutboxPayloads(storage, target, previous, null);
    return;
  }
  if (pendingLegacyTransfers.has(store) && retained.length < Object.keys(store.sessions).length) {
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
  options.beforeCommit?.();
  storage.setItem(target.key, payload);
  options.afterCommit?.();
  for (const source of pendingLegacyTransfers.get(store) ?? []) {
    if (storage.getItem(source.key) === source.raw) {
      try {
        storage.removeItem(source.key);
      } catch {}
      try {
        if (storage.getItem(source.key) === source.raw) {
          storage.setItem(source.key, "");
        }
      } catch {}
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
  if (withoutAgentId.supersededFailureRunId && isIncognitoSessionKey(scope.sessionKey)) {
    delete withoutAgentId.supersededFailureRunId;
  }
  const agentId = scope.agentId ?? parseAgentSessionKey(scope.sessionKey)?.agentId;
  return {
    ...withoutAgentId,
    sessionKey: scope.sessionKey,
    ...(agentId ? { agentId } : {}),
  };
}
