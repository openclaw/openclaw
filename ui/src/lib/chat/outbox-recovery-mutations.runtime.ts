import { isIncognitoSessionKey } from "../../../../src/shared/incognito-session-key.js";
import { readOfflineStorageScope } from "../../app/boot-record.ts";
import { getSafeSessionStorage } from "../../local-storage.ts";
import {
  createUiConversationMatcher,
  resolveStoredUiConversationIdentity,
  resolveUiConversationIdentity,
  uiConversationMatches,
  hasUiSessionDefaults,
} from "../sessions/session-key.ts";
import { isCapturedInterrupt } from "./chat-queue-order.ts";
import type {
  ChatAttachment,
  ChatGoalDraftMode,
  ChatQueueItem,
  ChatReplyTarget,
  HumanMention,
} from "./chat-types.ts";
import { findChatSubmissionMessage } from "./history-message-identity.ts";
import {
  TRANSFER_PREFIX,
  chatOutboxRecoveryParts,
  legacySource,
  removeLegacySource,
  readTransfer,
  sameRecovery,
  transferClaims,
  type ChatOutboxRecoveryEntry,
} from "./outbox-recovery.ts";
import { hasValidQueuedRoutingSessionKey } from "./outbox-store-codec.ts";
import { nextDraftRevision, readDraftRevisionState } from "./outbox-store-draft-state.ts";
import { outboxPayloadMatchesOwner, outboxStorageScope } from "./outbox-store-scope.ts";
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

class RecoveryConflict extends Error {
  constructor(readonly outcome: "conflict" | RecoveryDestinationIssue = "conflict") {
    super(outcome);
  }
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
  const matches = createUiConversationMatcher(state, state.sessionKey);
  const scopeKey = storedChatOutboxScopeKey(
    resolveStoredUiConversationIdentity(state, state.sessionKey),
  );
  const isCurrent = () =>
    state.chatMessages === messages &&
    state.currentSessionId === sessionId &&
    Boolean(state.sessionKey) &&
    storedChatOutboxScopeKey(resolveStoredUiConversationIdentity(state, state.sessionKey!)) ===
      scopeKey;
  const hasReceipt = (item: ChatQueueItem) => {
    if (item.sessionId && item.sessionId !== sessionId) {
      return false;
    }
    const proof = findChatSubmissionMessage(messages, item.sendRunId, true);
    return Boolean(proof && (proof.id !== null || proof.sequence !== null));
  };
  let retired = false;
  for (const entry of new Set(entries.flatMap(chatOutboxRecoveryParts))) {
    const source = parseStoredChatOutboxScope(entry.sourceScopeKey);
    if (!source || !entry.session.queue?.length) {
      continue;
    }
    const delivered = (item: ChatQueueItem) =>
      hasReceipt(item) &&
      (isCapturedInterrupt(item)
        ? matches(item.routingSessionKey ?? source.sessionKey, item.agentId ?? source.agentId)
        : storedChatOutboxScopeKey(source) === scopeKey);
    if (!entry.session.queue.some(delivered)) {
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
      !(entry.session.queue ?? []).every((item) =>
        outboxPayloadMatchesOwner(state, item, "recovery"),
      ) ||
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
      afterCommit?: () => void,
    ) =>
      writeStoredOutboxStore(storage, commitTarget, next, {
        requiredSessionKey,
        afterCommit,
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
    let store = readStoredOutboxStore(storage, target);
    if (destination && !resolveDestination(store)) {
      return "conflict";
    }
    const pendingDraft =
      !entry.parts && entry.id.startsWith("pending:") && !store.recovery[entry.id];
    if (pendingDraft) {
      store = planPendingComposerSessions(store, state, [entry.id]) ?? store;
    }
    const parts = chatOutboxRecoveryParts(entry);
    const legacyTarget = storageTargetForGateway(state.settings?.gatewayUrl);
    const pendingClaims = new Map<string, StoredComposerRecovery>();
    const recoveryIds: string[] = [];
    for (const part of parts) {
      const { id, owner: _owner, ...expected } = part;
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
          store.recovery[recoveryId] = expected;
          if (recoveryIds.length) {
            pendingClaims.set(recoveryId, expected);
          } else {
            if (!staged) {
              commit(target, store);
            }
            delete legacy.recovery[recoveryId];
            commit(legacyTarget, legacy);
          }
        }
      }
      if (!sameRecovery(store.recovery[recoveryId], expected) || !isCurrent()) {
        return "conflict";
      }
      recoveryIds.push(recoveryId);
    }
    if (destination && !pendingDraft) {
      // Plan after legacy custody is established; the final write counts the consumed receipt.
      const planned = planPendingComposerSessions(store, state, entry.remaining ? [] : recoveryIds);
      if (planned) {
        store.sessions = planned.sessions;
        store.recovery = planned.recovery;
      }
    }
    if (
      parts.some((part, index) => {
        const { id: _id, owner: _owner, ...expected } = part;
        return !sameRecovery(store.recovery[recoveryIds[index]!], expected);
      }) ||
      !isCurrent()
    ) {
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
          const interrupt = isCapturedInterrupt(item);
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
            !interrupt &&
            item.queueMode !== "steer";
          const restored = Object.assign({}, item, scope, {
            ...(!freshAdmission && item.routingSessionKey !== undefined && item.agentId
              ? { agentId: item.agentId }
              : {}),
            storageScope: outboxStorageScope(state, interrupt),
            ...(freshAdmission
              ? {
                  routingSessionKey: destination.liveScope.sessionKey,
                  sessionId: undefined,
                  sendRunId: undefined,
                  sendAttempts: 0,
                  sendRequestStartedAtMs: undefined,
                }
              : {
                  // Explicit confirmation records the verified live route, not its folded bucket.
                  routingSessionKey: item.routingSessionKey ?? destination.liveScope.sessionKey,
                }),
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
                interrupt
                  ? destination.liveScope.sessionKey
                  : (restored.routingSessionKey ?? scope.sessionKey),
                originalRoute,
                originalAgent,
                interrupt ? destination.liveScope.agentId : restored.agentId,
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
    for (const recoveryId of recoveryIds) {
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
      if (entry.remaining) {
        store.recovery[recoveryId] = { ...current, session: entry.remaining };
      } else if (retained) {
        store.recovery[recoveryId] = retained;
      } else {
        delete store.recovery[recoveryId];
      }
    }
    if (!isCurrent()) {
      return "conflict";
    }
    const stagedAccount = pendingClaims.size ? storage.getItem(target.key) : null;
    if (pendingClaims.size && !stagedAccount) {
      return "conflict";
    }
    commit(target, store, key, () => {
      if (!stagedAccount) {
        return;
      }
      try {
        const legacy = readStoredOutboxStore(storage, legacyTarget);
        for (const [id, expected] of pendingClaims) {
          if (!sameRecovery(legacy.recovery[id], expected)) {
            throw new RecoveryConflict();
          }
          delete legacy.recovery[id];
        }
        commit(legacyTarget, legacy);
      } catch (error) {
        storage.setItem(target.key, stagedAccount);
        throw error;
      }
    });
    notifyStoredChatOutboxChanges();
    return "completed";
  } catch (error) {
    return error instanceof RecoveryConflict ? error.outcome : "storage-failed";
  }
}
