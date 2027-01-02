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
  resolveStoredUiConversationIdentity,
  resolveUiConversationIdentity,
} from "../sessions/session-key.ts";
import { isCapturedInterrupt } from "./chat-queue-order.ts";
import type { ChatQueueItem } from "./chat-types.ts";
import {
  hasValidQueuedRoutingSessionKey,
  MAX_STORED_SESSIONS,
  normalizeStoredSession,
  type StoredComposerSession,
  type StoredComposerState as StoredComposerRecord,
  type StoredFailureRetirement,
} from "./outbox-store-codec.ts";
import { observeDraftRevision, rememberDraftRevision } from "./outbox-store-draft-state.ts";
import { retireRemovedOutboxPayloads } from "./outbox-store-payload-retirement.ts";
import {
  outboxStorageScope,
  storedChatOutboxScopeKey,
  UNRESOLVED_GLOBAL_AGENT_SCOPE,
  type ComposerStorageTarget,
  type StoredChatOutboxScope,
} from "./outbox-store-scope.ts";

export type { StoredComposerRecovery } from "./outbox-store-codec.ts";
export type StoredComposerState = StoredComposerRecord & {
  recoveryBlocked?: true;
  protectionPending?: "interrupt" | "move";
  protectionRetryAt?: number;
};
export { storedChatOutboxScopeKey } from "./outbox-store-scope.ts";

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

const savedSendState = Symbol("savedSendState");
type ProjectedQueueItem = ChatQueueItem & { [savedSendState]?: ChatQueueItem["sendState"] };

export function storedQueueSendState(item: ProjectedQueueItem) {
  return savedSendState in item ? item[savedSendState] : item.sendState;
}

function protectSessionInterrupts(
  session: StoredComposerSession,
  state: ChatComposerScope,
  upgrades?: ChatQueueItem[],
) {
  if (session.queue) {
    session.queue = session.queue.map((item) => {
      if (
        isCapturedInterrupt(item) &&
        item.storageScope &&
        item.storageScope === outboxStorageScope(state)
      ) {
        const next = { ...item, storageScope: outboxStorageScope(state, true) };
        upgrades?.push(next);
        return next;
      }
      return item;
    });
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

export const MAX_RECOVERY_ROWS = 80;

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
  if ((event.key === null && event.storageArea) || event.key?.startsWith(STORAGE_KEY_PREFIX)) {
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
    gatewayOwner,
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

export function resolvePendingComposerSessions(
  store: StoredComposerState,
  state: ChatComposerScope,
): boolean {
  if (store.protectionPending === "move") {
    return false;
  }
  const next = planPendingComposerSessions(store, state);
  if (!next) {
    return false;
  }
  store.recoveryBlocked = next.recoveryBlocked;
  if (store.sessions === next.sessions) {
    return false;
  }
  store.sessions = next.sessions;
  store.recovery = next.recovery;
  return true;
}

export function planPendingComposerSessions(
  store: StoredComposerState,
  state: ChatComposerScope,
  consumedRecoveryIds: readonly string[] = [],
  pendingDrafts?: StoredComposerState["recovery"],
): StoredComposerState | undefined {
  const pendingKeys = Object.keys(store.sessions).filter(
    (key) => store.sessions[key]?.awaitingDefaults,
  );
  if (!pendingKeys.length || !hasUiSessionDefaults(state)) {
    return undefined;
  }
  const next = { ...store, recovery: { ...store.recovery } };
  delete next.recoveryBlocked;
  for (const key of pendingKeys) {
    // A prior merge may have updated or resolved this destination already.
    const pending = next.sessions[key];
    if (!pending?.awaitingDefaults) {
      continue;
    }
    if (store.protectionPending && pending.queue?.some(isCapturedInterrupt)) {
      next.recoveryBlocked = true;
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
    protectSessionInterrupts(session, state);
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
    const recovery: StoredComposerState["recovery"] = {};
    const holdPending = (held: StoredComposerSession) => {
      const receipt = bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(held))));
      const id = `pending:${key}:${receipt}`;
      holdComposerRecovery({ recovery }, id, key, held);
      return id + recoverySlotSuffix();
    };
    const accepted = { ...session, ...(session.queue ? { queue: originalQueue } : {}) };
    const rebound = { ...session, ...(session.queue ? { queue } : {}) };
    if (rejected.length) {
      // Recovery retains the rejecting scope; moving these rows can make them appear valid.
      holdPending({ updatedAt: session.updatedAt, queue: rejected });
    }
    const destination = next.sessions[nextKey];
    let resolvedSession = rebound;
    let draftId: string | undefined;
    if (nextKey !== key && destination) {
      const existingIds = new Set(destination.queue?.map((item) => item.id));
      const conflict = accepted.queue?.some((item) => existingIds.has(item.id));
      const sourceNewer = (accepted.draftRevision ?? 0) > (destination.draftRevision ?? 0);
      if (conflict || (hasStoredComposerDraftInput(accepted) && !sourceNewer)) {
        draftId = holdPending(accepted);
        resolvedSession = destination;
      } else {
        const draftOwner = sourceNewer ? rebound : destination;
        resolvedSession = {
          ...draftOwner,
          queue: [...(destination.queue ?? []), ...(rebound.queue ?? [])],
          updatedAt: Math.max(accepted.updatedAt, destination.updatedAt),
        };
      }
    }
    const recoveryIds = new Set([...Object.keys(next.recovery), ...Object.keys(recovery)]);
    for (const id of consumedRecoveryIds) {
      recoveryIds.delete(id);
    }
    if (recoveryIds.size > MAX_RECOVERY_ROWS) {
      next.recoveryBlocked = true;
      const draft = draftId && recovery[draftId];
      if (
        pendingDrafts &&
        recoveryIds.size === MAX_RECOVERY_ROWS + 1 &&
        draftId &&
        draft &&
        !next.recovery[draftId] &&
        hasStoredComposerDraftInput(draft.session) &&
        accepted.queue?.some(isCapturedInterrupt)
      ) {
        pendingDrafts[draftId] = draft;
      }
      continue;
    }
    if (next.sessions === store.sessions) {
      next.sessions = { ...store.sessions };
    }
    Object.assign(next.recovery, recovery);
    next.sessions[nextKey] = resolvedSession;
    if (nextKey !== key) {
      delete next.sessions[key];
    }
  }
  return next.sessions !== store.sessions || next.recoveryBlocked ? next : undefined;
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

export function recoverySlotSuffix(item?: ChatQueueItem) {
  return ":" + JSON.stringify(item?.attachmentPayload?.recoveryScope ?? null);
}

export const recoveryRoute = (item: ChatQueueItem) =>
  JSON.stringify([item.routingSessionKey ?? item.sessionKey, item.agentId]);

function holdComposerRecovery(
  store: Pick<StoredComposerState, "recovery">,
  id: string,
  sourceScopeKey: string,
  session: StoredComposerSession,
): void {
  const { queue, ...draft } = session;
  const groups: Record<string, ChatQueueItem[]> = {};
  const draftId = id + recoverySlotSuffix();
  if (hasStoredComposerDraftInput(draft)) {
    groups[draftId] = [];
  }
  for (const item of queue ?? []) {
    const prefix = isCapturedInterrupt(item) ? "interrupt:" : "";
    let key = prefix + id + recoverySlotSuffix(item);
    for (let first = groups[key]?.[0]; first; first = groups[key]?.[0]) {
      if (!prefix || recoveryRoute(first) === recoveryRoute(item)) {
        break;
      }
      key = prefix + key;
    }
    (groups[key] ??= []).push(item);
  }
  for (const [key, rows] of Object.entries(groups)) {
    store.recovery[key] = {
      sourceVersion: 4,
      sourceScopeKey,
      session: {
        ...(key === draftId
          ? draft
          : { updatedAt: session.updatedAt, draftRevision: session.draftRevision }),
        ...(rows.length ? { queue: rows } : {}),
      },
    };
  }
}

export function readStoredOutboxStore(
  storage: Storage,
  target: ComposerStorageTarget,
  admitted?: ChatComposerScope,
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
    const upgrades: ProjectedQueueItem[] = [];
    for (const [key, value] of Object.entries(store.sessions)) {
      const scope = parseStoredChatOutboxScope(key);
      const session = normalizeStoredSession(value, scope ?? undefined);
      if (!session) {
        throw new Error("Invalid chat outbox record");
      }
      stripPrivateQueueRetirement(session.queue, isIncognitoSessionKey(scope?.sessionKey));
      if (admitted && !session.awaitingDefaults) {
        protectSessionInterrupts(session, admitted, upgrades);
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
    if (admitted && upgrades.length) {
      const scope = outboxStorageScope(admitted);
      try {
        writeStoredOutboxStore(storage, target, store);
      } catch {
        for (const item of upgrades) {
          item.storageScope = scope;
          item[savedSendState] = item.sendState;
          item.sendState = "held";
        }
        store.protectionPending = "interrupt";
        store.recoveryBlocked = true;
        return store;
      }
    }
  }
  if (!target.recoveryScope && retireStoredIncognitoDrafts(store)) {
    try {
      writeStoredOutboxStore(storage, target, store);
    } catch {}
  }
  return store;
}

const nextProtectionRetry = () => performance.now() + 30_000;

export function isOutboxQuotaError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "QuotaExceededError";
}

export function deferPendingOutboxMove(storage: Storage, key: string, store: StoredComposerState) {
  const retry =
    !store.protectionPending &&
    Object.values(store.sessions).some(
      (row) => row.awaitingDefaults && row.queue?.some(isCapturedInterrupt),
    );
  store.protectionPending = retry ? "interrupt" : "move";
  store.protectionRetryAt = nextProtectionRetry();
  projectedStoreByStorage.get(storage)?.set(key, store);
  return retry;
}

export function readProjectedOutboxStore(
  storage: Storage,
  target: ComposerStorageTarget,
  admitted?: ChatComposerScope,
  protect?: boolean | "quota",
): StoredComposerState {
  const byKey = projectedStoreByStorage.get(storage);
  const cached = !target.unavailable && byKey?.get(target.key);
  if (
    cached &&
    (cached.protectionRetryAt
      ? performance.now() < cached.protectionRetryAt
      : protect === undefined)
  ) {
    return cached;
  }
  const store = readStoredOutboxStore(storage, target, admitted);
  if (store.protectionPending || protect === "quota") {
    store.protectionRetryAt = nextProtectionRetry();
  } else if (protect !== undefined) {
    return store;
  }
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
      const store = readProjectedOutboxStore(storage, storageTargetForComposer(state), state);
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
  void import("./outbox-mirror.ts").then((mirror) => mirror.mirrorOutboxes(target)).catch(() => {});
  retireStoredIncognitoDrafts(store);
  retireEmptyComposerRecovery(store);
  const previous = storage.getItem(target.key);
  if (Object.keys(store.recovery).length > MAX_RECOVERY_ROWS) {
    throw new Error("Chat outbox recovery limit reached; source retained");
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
  const retiredFailureRuns = normalizeOutboxFailureRetirements(store.retiredFailureRuns ?? {});
  const hasRetiredFailureRuns = Object.keys(retiredFailureRuns).length > 0;
  if (retained.length === 0 && !hasRetiredFailureRuns && Object.keys(store.recovery).length === 0) {
    options.beforeCommit?.();
    storage.removeItem(target.key);
    options.afterCommit?.();
    retireRemovedOutboxPayloads(storage, target, previous, null);
    return;
  }
  const retainedStore: StoredComposerState = {
    version: 4,
    gatewayOwner: target.gatewayOwner,
    sessions: Object.fromEntries(retained),
    recovery: store.recovery,
    ...(hasRetiredFailureRuns ? { retiredFailureRuns } : {}),
  };
  const payload = JSON.stringify(
    retainedStore,
    store.protectionPending &&
      ((_, row: unknown) =>
        isRecord(row) && savedSendState in row ? { ...row, sendState: row[savedSendState] } : row),
  );
  options.beforeCommit?.();
  storage.setItem(target.key, payload);
  options.afterCommit?.();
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
