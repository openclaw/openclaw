import { isIncognitoSessionKey } from "../../../../src/shared/incognito-session-key.js";
import { readOfflineStorageScope } from "../../app/boot-record.ts";
import { getSafeSessionStorage } from "../../local-storage.ts";
import {
  resolveStoredUiConversationIdentity,
  resolveUiConversationIdentity,
  uiConversationMatches,
  hasUiSessionDefaults,
} from "../sessions/session-key.ts";
import type {
  ChatAttachment,
  ChatGoalDraftMode,
  ChatQueueItem,
  ChatReplyTarget,
  HumanMention,
} from "./chat-types.ts";
import { findChatSubmissionMessage } from "./history-message-identity.ts";
import { hasValidQueuedRoutingSessionKey } from "./outbox-store-codec.ts";
import { nextDraftRevision, readDraftRevisionState } from "./outbox-store-draft-state.ts";
import { outboxPayloadCanRecover } from "./outbox-store-scope.ts";
import type { ComposerStorageTarget, StoredChatOutboxScope } from "./outbox-store-scope.ts";
import {
  hasStoredComposerDraftInput,
  notifyStoredChatOutboxChanges,
  parseStoredChatOutboxScope,
  readStoredOutboxStore,
  planPendingComposerSessions,
  storedChatOutboxScopeKey,
  storageTargetForGateway,
  storageTargetForComposer,
  writeStoredOutboxStore,
  type ChatComposerScope,
  type StoredComposerRecovery,
  type StoredComposerState,
} from "./outbox-store.ts";

export type ChatOutboxRecoveryEntry = StoredComposerRecovery & {
  id: string;
  owner: { gatewayOwner: string; recoveryScope?: string };
};
type RecoveryMutationResult = "completed" | "conflict" | "storage-failed";
type RecoveryDestinationIssue = "destination-mismatch" | "destination-unavailable";
type ChatOutboxRecoveryResult =
  | "restored"
  | Exclude<RecoveryMutationResult, "completed">
  | RecoveryDestinationIssue;

type RecoveryHost = ChatComposerScope & {
  sessionKey?: string;
  currentSessionId?: string | null;
  connectionEpoch?: number;
  chatMessage?: string;
  chatMentions?: readonly HumanMention[];
  chatGoalDraftMode?: ChatGoalDraftMode | null;
  chatReplyTarget?: ChatReplyTarget | null;
  chatAttachments?: readonly ChatAttachment[];
  chatQueue?: readonly ChatQueueItem[];
  chatMessages?: readonly unknown[];
};

const TRANSFER_PREFIX = "transfer:";
function readTransfer(id: string): { account: string; sourceId: string } | undefined {
  if (!id.startsWith(TRANSFER_PREFIX)) {
    return undefined;
  }
  const value: unknown = JSON.parse(id.slice(TRANSFER_PREFIX.length));
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    typeof value[0] !== "string" ||
    !value[0] ||
    typeof value[1] !== "string" ||
    !value[1]
  ) {
    throw new Error("Invalid outbox recovery transfer");
  }
  return { account: value[0], sourceId: value[1] };
}

function sameRecovery(
  left: StoredComposerRecovery | undefined,
  right: StoredComposerRecovery | undefined,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function legacySource(store: StoredComposerState, id: string): StoredComposerRecovery | undefined {
  const key = id.slice(id.indexOf(":") + 1);
  const session = store.sessions[key];
  return id.startsWith("legacy-session:")
    ? session && { sourceVersion: 4, sourceScopeKey: key, session }
    : store.recovery[key];
}

function removeLegacySource(store: StoredComposerState, id: string): void {
  const key = id.slice(id.indexOf(":") + 1);
  if (id.startsWith("legacy-session:")) {
    delete store.sessions[key];
  } else {
    delete store.recovery[key];
  }
}

function transferClaims(
  storage: Storage,
  target: ComposerStorageTarget,
  legacy: StoredComposerState,
) {
  const stores = [legacy];
  const prefix = target.unscopedKey + ":account:";
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (key?.startsWith(prefix)) {
      stores.push(
        readStoredOutboxStore(storage, {
          ...target,
          key,
          recoveryScope: decodeURIComponent(key.slice(prefix.length)),
        }),
      );
    }
  }
  return stores.flatMap((store) =>
    Object.entries(store.recovery).flatMap(([id, entry]) => {
      const transfer = readTransfer(id);
      return transfer ? [{ ...transfer, entry }] : [];
    }),
  );
}

class RecoveryConflict extends Error {
  constructor(readonly outcome: "conflict" | RecoveryDestinationIssue = "conflict") {
    super(outcome);
  }
}

export function readChatOutboxRecovery(state: ChatComposerScope): {
  entries: ChatOutboxRecoveryEntry[];
  blocked: boolean;
} {
  const storage = getSafeSessionStorage();
  if (!storage) {
    throw new Error("Browser storage is unavailable");
  }
  const target = storageTargetForComposer(state);
  const store = readStoredOutboxStore(storage, target);
  const legacy = target.recoveryScope
    ? readStoredOutboxStore(storage, storageTargetForGateway(state.settings?.gatewayUrl))
    : null;
  const recovery: Record<string, StoredComposerRecovery> = {};
  const add = (id: string, entry: StoredComposerRecovery, isLegacy = false) => {
    const account = readTransfer(id)?.account;
    if (account && account !== target.recoveryScope) {
      return;
    }
    const key = isLegacy && !account ? "legacy-recovery:" + id : id;
    if (recovery[key] && !sameRecovery(recovery[key], entry)) {
      throw new Error("Conflicting outbox recovery transfer");
    }
    recovery[key] = entry;
  };
  for (const [id, entry] of Object.entries(store.recovery)) {
    add(id, entry);
  }
  if (legacy) {
    const claims = transferClaims(
      storage,
      storageTargetForGateway(state.settings?.gatewayUrl),
      legacy,
    );
    const claimed = (id: string, entry: StoredComposerRecovery) =>
      claims.some((claim) => claim.sourceId === id && sameRecovery(claim.entry, entry));
    for (const [key, session] of Object.entries(legacy.sessions)) {
      const id = "legacy-session:" + key;
      const entry: StoredComposerRecovery = { sourceVersion: 4, sourceScopeKey: key, session };
      if (!claimed(id, entry)) {
        recovery[id] = entry;
      }
    }
    for (const [key, entry] of Object.entries(legacy.recovery)) {
      if (!claimed("legacy-recovery:" + key, entry)) {
        add(key, entry, true);
      }
    }
  }
  return {
    entries: Object.entries(recovery)
      .filter(
        ([, entry]) =>
          (hasStoredComposerDraftInput(entry.session) || Boolean(entry.session.queue?.length)) &&
          (entry.session.queue ?? []).every((item) => outboxPayloadCanRecover(state, item)),
      )
      .map(([id, entry]) =>
        Object.assign({}, entry, {
          id,
          owner: { gatewayOwner: target.gatewayOwner, recoveryScope: target.recoveryScope },
        }),
      ),
    blocked: store.recoveryBlocked === true || legacy?.recoveryBlocked === true,
  };
}

export function captureChatOutboxRecoveryDestination(
  state: RecoveryHost,
  scope: StoredChatOutboxScope,
) {
  const storage = getSafeSessionStorage();
  const recoveryScope = readOfflineStorageScope(state);
  if (
    !storage ||
    !recoveryScope ||
    !hasUiSessionDefaults(state) ||
    state.selectedChatSessionIncognito ||
    isIncognitoSessionKey(scope.sessionKey) ||
    (state.connected && state.client && !state.client.recoveryScopeReady)
  ) {
    return null;
  }
  const target = storageTargetForComposer(state);
  const original = readStoredOutboxStore(storage, target);
  // Capture only previews migration; restore may consume the slot needed by its plan.
  const store = planPendingComposerSessions(original, state) ?? original;
  // Bare stored addresses keep their original spelling even when live routing normalizes it.
  const liveScope = resolveUiConversationIdentity(state, scope.sessionKey, scope.agentId);
  const storeSessionKey = storedChatOutboxScopeKey(
    resolveStoredUiConversationIdentity(state, scope.sessionKey, scope.agentId),
  );
  const session = store.sessions[storeSessionKey] ?? null;
  return {
    scope,
    liveScope,
    storeSessionKey,
    gatewayOwner: target.gatewayOwner,
    recoveryScope,
    session: JSON.stringify(session),
    input: JSON.stringify([
      state.sessionKey,
      state.currentSessionId,
      state.connectionEpoch,
      state.chatMessage,
      state.chatMentions,
      state.chatGoalDraftMode,
      state.chatReplyTarget,
      state.chatAttachments,
      state.chatQueue,
    ]),
    revision: readDraftRevisionState(storage, target.key, storeSessionKey, session?.draftRevision)
      .latestAttempt,
  };
}

export function restoreChatOutboxRecovery(
  state: RecoveryHost,
  entry: ChatOutboxRecoveryEntry,
  destination: NonNullable<ReturnType<typeof captureChatOutboxRecoveryDestination>>,
  minimumRevision = 0,
): ChatOutboxRecoveryResult {
  const result = consumeChatOutboxRecovery(state, entry, destination, minimumRevision);
  return result === "completed" ? "restored" : result;
}

export function discardChatOutboxRecovery(
  state: RecoveryHost,
  entry: ChatOutboxRecoveryEntry,
  isCurrent: () => boolean = () => true,
): "discarded" | "conflict" | "storage-failed" {
  const result = consumeChatOutboxRecovery(state, entry, null, 0, isCurrent);
  return result === "completed" ? "discarded" : result;
}

export function retireDeliveredChatOutboxRecovery(
  state: RecoveryHost,
  entries: readonly ChatOutboxRecoveryEntry[],
): "retired" | "unchanged" | "conflict" | "storage-failed" {
  if (!entries.length || !state.sessionKey || !hasUiSessionDefaults(state)) {
    return "unchanged";
  }
  const messages = state.chatMessages;
  const sessionId = state.currentSessionId;
  const scopeKey = storedChatOutboxScopeKey(
    resolveStoredUiConversationIdentity(state, state.sessionKey),
  );
  const isCurrent = () =>
    state.chatMessages === messages &&
    state.currentSessionId === sessionId &&
    Boolean(state.sessionKey) &&
    storedChatOutboxScopeKey(resolveStoredUiConversationIdentity(state, state.sessionKey!)) ===
      scopeKey;
  const delivered = (item: ChatQueueItem) => {
    if (item.sessionId && item.sessionId !== sessionId) {
      return false;
    }
    const proof = findChatSubmissionMessage(messages, item.sendRunId, true);
    return Boolean(proof && (proof.id !== null || proof.sequence !== null));
  };
  let retired = false;
  for (const entry of entries) {
    const source = parseStoredChatOutboxScope(entry.sourceScopeKey);
    if (
      !source ||
      storedChatOutboxScopeKey(source) !== scopeKey ||
      !entry.session.queue?.some(delivered)
    ) {
      continue;
    }
    const unowned =
      entry.id.startsWith("legacy-session:") || entry.id.startsWith("legacy-recovery:");
    if (
      unowned &&
      (hasStoredComposerDraftInput(entry.session) || !entry.session.queue.every(delivered))
    ) {
      continue;
    }
    const result = consumeChatOutboxRecovery(state, entry, null, 0, isCurrent, delivered);
    if (result !== "completed") {
      return result;
    }
    retired = true;
  }
  return retired ? "retired" : "unchanged";
}

function consumeChatOutboxRecovery(
  state: RecoveryHost,
  entry: ChatOutboxRecoveryEntry,
  destination: NonNullable<ReturnType<typeof captureChatOutboxRecoveryDestination>>,
  minimumRevision?: number,
): RecoveryMutationResult | RecoveryDestinationIssue;
function consumeChatOutboxRecovery(
  state: RecoveryHost,
  entry: ChatOutboxRecoveryEntry,
  destination: null,
  minimumRevision?: number,
  isCurrentRequest?: () => boolean,
  delivered?: (item: ChatQueueItem) => boolean,
): RecoveryMutationResult;
function consumeChatOutboxRecovery(
  state: RecoveryHost,
  entry: ChatOutboxRecoveryEntry,
  destination: ReturnType<typeof captureChatOutboxRecoveryDestination>,
  minimumRevision = 0,
  isCurrentRequest: () => boolean = () => true,
  delivered?: (item: ChatQueueItem) => boolean,
): RecoveryMutationResult | RecoveryDestinationIssue {
  const storage = getSafeSessionStorage();
  if (!storage) {
    return "storage-failed";
  }
  try {
    const client = state.client;
    const target = storageTargetForComposer(state);
    const connectionEpoch = state.connectionEpoch;
    const isCurrent = () =>
      isCurrentRequest() &&
      state.client === client &&
      state.connectionEpoch === connectionEpoch &&
      !state.selectedChatSessionIncognito &&
      !isIncognitoSessionKey(state.sessionKey) &&
      Boolean(target.recoveryScope) &&
      entry.owner.gatewayOwner === target.gatewayOwner &&
      entry.owner.recoveryScope === target.recoveryScope &&
      storageTargetForComposer(state).key === target.key;
    if (
      !isCurrent() ||
      !(entry.session.queue ?? []).every((item) => outboxPayloadCanRecover(state, item)) ||
      (destination &&
        JSON.stringify(captureChatOutboxRecoveryDestination(state, destination.scope)) !==
          JSON.stringify(destination))
    ) {
      return "conflict";
    }
    const commit = (
      commitTarget: ComposerStorageTarget,
      next: StoredComposerState,
      requiredSessionKey?: string,
    ) =>
      writeStoredOutboxStore(storage, commitTarget, next, {
        requiredSessionKey,
        beforeCommit: () => {
          if (!isCurrent()) {
            throw new RecoveryConflict();
          }
        },
      });
    const resolveDestination = (store: StoredComposerState) => {
      if (!destination) {
        return null;
      }
      const scope = resolveStoredUiConversationIdentity(
        state,
        destination.scope.sessionKey,
        destination.scope.agentId,
      );
      const key = storedChatOutboxScopeKey(scope);
      const session = store.sessions[key];
      return key !== destination.storeSessionKey ||
        session?.draft ||
        session?.goalMode ||
        session?.replyTarget ||
        session?.queue?.length
        ? null
        : { scope, key };
    };
    const store = readStoredOutboxStore(storage, target);
    if (destination && !resolveDestination(store)) {
      return "conflict";
    }
    const { id, owner: _owner, ...expected } = entry;
    const legacyTarget = storageTargetForGateway(state.settings?.gatewayUrl);
    const transfer = readTransfer(id);
    const account = transfer?.account;
    const sourceId = transfer?.sourceId ?? id;
    let recoveryId = id;
    if (account || id.startsWith("legacy-")) {
      if (account && account !== target.recoveryScope) {
        return "conflict";
      }
      const legacy = readStoredOutboxStore(storage, legacyTarget);
      recoveryId = account ? id : TRANSFER_PREFIX + JSON.stringify([target.recoveryScope, id]);
      if (!account) {
        const source = legacySource(legacy, id);
        if (source) {
          if (
            !sameRecovery(source, expected) ||
            transferClaims(storage, legacyTarget, legacy).some(
              (claim) => claim.sourceId === id && sameRecovery(claim.entry, expected),
            ) ||
            legacy.recovery[recoveryId] ||
            store.recovery[recoveryId] ||
            !isCurrent()
          ) {
            return "conflict";
          }
          legacy.recovery[recoveryId] = expected;
          removeLegacySource(legacy, id);
          commit(legacyTarget, legacy);
        }
      }
      let claimed = legacy.recovery[recoveryId];
      const staged = store.recovery[recoveryId];
      if (
        (!claimed && !staged) ||
        (claimed && !sameRecovery(claimed, expected)) ||
        (staged && !sameRecovery(staged, expected)) ||
        !isCurrent()
      ) {
        return "conflict";
      }
      if (account && sameRecovery(legacySource(legacy, sourceId), expected)) {
        legacy.recovery[recoveryId] = expected;
        removeLegacySource(legacy, sourceId);
        commit(legacyTarget, legacy);
        claimed = legacy.recovery[recoveryId];
      }
      if (claimed) {
        if (!store.recovery[recoveryId]) {
          if (!isCurrent()) {
            return "conflict";
          }
          store.recovery[recoveryId] = expected;
          commit(target, store);
        }
        delete legacy.recovery[recoveryId];
        commit(legacyTarget, legacy);
      }
    }
    if (destination) {
      // Plan after legacy custody is established; the final write counts the consumed receipt.
      const planned = planPendingComposerSessions(store, state);
      if (planned) {
        store.sessions = planned.sessions;
        store.recovery = planned.recovery;
      }
    }
    if (!sameRecovery(store.recovery[recoveryId], expected) || !isCurrent()) {
      return "conflict";
    }
    let key: string | undefined;
    if (destination) {
      const resolved = resolveDestination(store);
      if (!resolved) {
        return "conflict";
      }
      const { scope } = resolved;
      key = resolved.key;
      const session = entry.session;
      const source = parseStoredChatOutboxScope(entry.sourceScopeKey);
      const changesStoredConversation =
        source &&
        storedChatOutboxScopeKey(
          resolveStoredUiConversationIdentity(state, source.sessionKey, source.agentId),
        ) !== key;
      store.sessions[key] = {
        ...session,
        awaitingDefaults: undefined,
        draftRevision: nextDraftRevision(
          Math.max(minimumRevision, destination.revision, session.draftRevision ?? 0),
        ),
        queue: session.queue?.map((item) => {
          // Stored-scope moves remain fresh admissions; opaque live destinations can
          // also change while sharing a bucket. Commands and active intents keep identity.
          const originalRoute = item.routingSessionKey ?? source?.sessionKey ?? item.sessionKey;
          const originalAgent = item.agentId ?? source?.agentId;
          const originScope = source ?? {
            sessionKey: item.sessionKey ?? item.routingSessionKey ?? "",
            agentId: item.agentId,
          };
          // Quarantine preserves conflicting item facts; choosing a bucket must not erase them.
          const sourceConsistent = hasValidQueuedRoutingSessionKey(
            { ...item, routingSessionKey: item.sessionKey ?? originScope.sessionKey },
            originScope,
          );
          const sourceValid = hasValidQueuedRoutingSessionKey(item, originScope);
          const freshAdmission =
            (changesStoredConversation ||
              !sourceConsistent ||
              !sourceValid ||
              !originalRoute ||
              !uiConversationMatches(
                state,
                destination.liveScope.sessionKey,
                originalRoute,
                originalAgent,
                destination.liveScope.agentId,
              )) &&
            !item.intent &&
            !item.localCommandName &&
            item.queueMode !== "steer";
          const restored = Object.assign({}, item, scope, {
            ...(!freshAdmission && item.routingSessionKey !== undefined && item.agentId
              ? { agentId: item.agentId }
              : {}),
            storageScope: JSON.stringify([destination.gatewayOwner, destination.recoveryScope]),
            ...(freshAdmission
              ? {
                  routingSessionKey: destination.liveScope.sessionKey,
                  sessionId: undefined,
                  sendRunId: undefined,
                  sendAttempts: 0,
                  sendRequestStartedAtMs: undefined,
                }
              : {}),
            sendState:
              !freshAdmission &&
              (item.sendState === "held" ||
                (item.sendAttempts ?? 0) > 0 ||
                item.sendRequestStartedAtMs !== undefined)
                ? "held"
                : "failed",
            sendError:
              (freshAdmission ? undefined : item.sendError) ??
              "Recovered message. Review this destination and retry when ready.",
          });
          // Restricted inputs cannot gain authority by discarding contradictory provenance.
          if (!freshAdmission) {
            if (
              !originalRoute ||
              ((!sourceConsistent || !sourceValid) &&
                hasValidQueuedRoutingSessionKey(restored, scope))
            ) {
              throw new RecoveryConflict("destination-unavailable");
            }
            if (
              !uiConversationMatches(
                state,
                restored.routingSessionKey ?? scope.sessionKey,
                originalRoute,
                originalAgent,
                restored.agentId,
              )
            ) {
              throw new RecoveryConflict(
                sourceConsistent && sourceValid
                  ? "destination-mismatch"
                  : "destination-unavailable",
              );
            }
          }
          return restored;
        }),
      };
    }
    const current = store.recovery[recoveryId]!;
    const remainingQueue = delivered
      ? current.session.queue?.filter((item) => !delivered(item))
      : [];
    const retained =
      delivered && (hasStoredComposerDraftInput(current.session) || remainingQueue?.length)
        ? {
            ...current,
            session: { ...current.session, queue: remainingQueue },
          }
        : undefined;
    if (retained) {
      store.recovery[recoveryId] = retained;
    } else {
      delete store.recovery[recoveryId];
    }
    if (!isCurrent()) {
      return "conflict";
    }
    commit(target, store, key);
    notifyStoredChatOutboxChanges();
    return "completed";
  } catch (error) {
    return error instanceof RecoveryConflict ? error.outcome : "storage-failed";
  }
}
