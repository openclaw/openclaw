import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { restoreGoalDraft, storeGoalDraft } from "../../lib/chat/goal-draft.ts";
import { readHumanMentions } from "../../lib/chat/human-mentions.ts";
import {
  captureDraftReplacement,
  nextDraftRevision,
  rememberDraftAttempt,
  rememberDraftEdit,
  rememberDraftRevision,
  readDraftRevisionState,
} from "../../lib/chat/outbox-store-draft-state.ts";
import {
  outboxPayloadMatchesOwner,
  storedChatDraftScopeKey,
  storedChatOutboxScopeKey,
  resolveChatDraftScope,
  CHAT_DRAFT_PREFIX,
  type StoredChatOutboxScope,
} from "../../lib/chat/outbox-store-scope.ts";
import {
  clearStoredComposerDraftInput,
  notifyDraftPresence,
  notifyStoredChatOutboxChanges,
  readStoredOutboxStore as readStore,
  resolvePendingComposerSessions,
  storageTargetForComposer,
  writeStoredOutboxStore as writeStore,
  type ChatComposerScope,
} from "../../lib/chat/outbox-store.ts";
import {
  hasUiSessionDefaults,
  resolveStoredUiConversationIdentity,
} from "../../lib/sessions/session-key.ts";
import { getSafeSessionStorage } from "../../local-storage.ts";
import { normalizeChatComposerDraft } from "./composer-draft.ts";
import {
  captureChatComposerOwner,
  isChatComposerOwnerCurrent,
  isIncognitoComposerScope,
  type ChatComposerPersistenceState,
  type ChatComposerPersistOptions,
  type ChatComposerPersistStatus,
  type ChatComposerDraftRevisionState,
  type ChatComposerDraftSnapshot,
  type StoredChatComposerSnapshot,
} from "./composer-persistence-state.ts";
import { serializeQueueItemForScope } from "./composer-queue-persistence.ts";

export function loadCapturedChatComposerState(
  state: ChatComposerScope,
  captured: StoredChatOutboxScope,
): {
  snapshot: StoredChatComposerSnapshot | null;
  revisions: ChatComposerDraftRevisionState;
} {
  const empty = { snapshot: null, revisions: { committed: 0, latestAttempt: 0 } };
  const storage = getSafeSessionStorage();
  if (!storage) {
    return empty;
  }
  try {
    const target = storageTargetForComposer(state);
    const store = readStore(storage, target);
    const migrated = resolvePendingComposerSessions(store, state);
    if (migrated) {
      // A failed move must not restore an uncommitted destination into the composer.
      writeStore(storage, target, store);
    }
    const scopeKey = storedChatDraftScopeKey(captured);
    const session = store.sessions[scopeKey];
    if (
      session &&
      isIncognitoComposerScope(state, captured) &&
      clearStoredComposerDraftInput(session)
    ) {
      try {
        writeStore(storage, target, store);
        notifyStoredChatOutboxChanges();
      } catch {}
    }
    rememberDraftRevision(storage, target.key, scopeKey, session?.draftRevision);
    const revisions = readDraftRevisionState(storage, target.key, scopeKey, session?.draftRevision);
    const queueScope = scopeKey.startsWith(CHAT_DRAFT_PREFIX)
      ? resolveStoredUiConversationIdentity(state, captured.sessionKey, captured.agentId)
      : captured;
    const queue =
      queueScope === captured
        ? session?.queue
        : store.sessions[storedChatOutboxScopeKey(queueScope)]?.queue;
    const draft = normalizeChatComposerDraft(session?.draft ?? "");
    if (
      !draft &&
      session?.draftAttachmentVersion === undefined &&
      !session?.goalMode &&
      !session?.replyTarget &&
      !queue?.length
    ) {
      return { snapshot: null, revisions };
    }
    return {
      revisions,
      snapshot: {
        draft,
        attachmentVersion: session?.draftAttachmentVersion,
        mentions: session?.draftMentions,
        goalMode: restoreGoalDraft(session),
        replyTarget: session?.replyTarget,
        queue: (queue ?? [])
          .filter((item) => outboxPayloadMatchesOwner(state, item))
          .map((item) => serializeQueueItemForScope(item, queueScope))
          .filter((item): item is ChatQueueItem => item !== null),
      },
    };
  } catch {
    return empty;
  }
}

export function markChatComposerEdit(
  state: ChatComposerPersistenceState,
  draftRevision?: number,
): void {
  const scope = resolveChatDraftScope(state, state.sessionKey);
  const revision =
    draftRevision ??
    nextDraftRevision(loadCapturedChatComposerState(state, scope).revisions.latestAttempt);
  rememberDraftEdit(
    getSafeSessionStorage() ?? state,
    storageTargetForComposer(state).key,
    storedChatDraftScopeKey(scope),
    revision,
  );
}

export function captureChatComposerReplacement(
  state: ChatComposerPersistenceState,
  sessionKey: string,
  agentId?: string,
): () => boolean {
  const scope = resolveChatDraftScope(state, sessionKey, agentId);
  const { revisions } = loadCapturedChatComposerState(state, scope);
  return captureDraftReplacement(
    getSafeSessionStorage() ?? state,
    storageTargetForComposer(state).key,
    storedChatDraftScopeKey(scope),
    revisions.latestAttempt,
  );
}

export function loadChatComposerState(
  state: ChatComposerScope,
  sessionKey: string,
  agentIdOverride?: string,
) {
  return loadCapturedChatComposerState(
    state,
    resolveChatDraftScope(state, sessionKey, agentIdOverride),
  );
}

export function draftMetadata(
  mentions?: ChatComposerPersistOptions["mentions"],
  goalMode?: ChatComposerPersistOptions["goalMode"],
  replyTarget?: ChatComposerPersistOptions["replyTarget"],
) {
  return JSON.stringify([mentions ?? [], goalMode, replyTarget]);
}

export function persistCapturedChatComposerStateResult(
  state: ChatComposerPersistenceState,
  captured: Pick<ChatComposerDraftSnapshot, "scope" | "awaitingDefaults"> & { incognito?: boolean },
  options: ChatComposerPersistOptions = {},
): ChatComposerPersistStatus {
  const storage = getSafeSessionStorage();
  if (!storage || !captured.scope.sessionKey.trim()) {
    return "storage-failed";
  }
  try {
    const owner = captureChatComposerOwner(state);
    const target = storageTargetForComposer(state);
    const store = readStore(storage, target);
    const storeSessionKey = storedChatDraftScopeKey(captured.scope);
    const session = store.sessions[storeSessionKey] ?? null;
    const incognito = captured.incognito || isIncognitoComposerScope(state, captured.scope);
    const draft = incognito
      ? ""
      : normalizeChatComposerDraft(
          Object.hasOwn(options, "draft") ? (options.draft ?? "") : state.chatMessage,
        );
    const goalMode = incognito
      ? null
      : Object.hasOwn(options, "goalMode")
        ? options.goalMode
        : state.chatGoalDraftMode;
    const replyTarget = incognito
      ? null
      : Object.hasOwn(options, "replyTarget")
        ? options.replyTarget
        : state.chatReplyTarget;
    const mentions = readHumanMentions(
      draft,
      Object.hasOwn(options, "mentions") ? options.mentions : state.chatMentions,
    );
    const attachmentVersion = incognito ? undefined : options.attachmentVersion;
    const metadata = draftMetadata(mentions, goalMode, replyTarget);
    const matchesDraftMetadata = (saved: typeof session) =>
      saved?.draftAttachmentVersion === attachmentVersion &&
      draftMetadata(
        saved?.draftMentions,
        restoreGoalDraft(saved ?? undefined),
        saved?.replyTarget,
      ) === metadata;
    const storedDraftRevision = session?.draftRevision;
    rememberDraftRevision(storage, target.key, storeSessionKey, storedDraftRevision);
    const { committed: committedDraftRevision, latestAttempt: newestDraftAttempt } =
      readDraftRevisionState(storage, target.key, storeSessionKey, storedDraftRevision);
    const draftRevision = options.draftRevision ?? nextDraftRevision(newestDraftAttempt);
    if (!Number.isSafeInteger(draftRevision) || draftRevision <= 0) {
      return "conflict";
    }
    const storedDraft = normalizeChatComposerDraft(session?.draft ?? "");
    const sameDraft = storedDraft === draft && matchesDraftMetadata(session);
    const expectedDraftRevision = options.expectedDraftRevision;
    const committedMatchesExpected =
      expectedDraftRevision === undefined ||
      committedDraftRevision === expectedDraftRevision ||
      (storedDraftRevision === draftRevision && sameDraft);
    if (
      !committedMatchesExpected ||
      draftRevision < newestDraftAttempt ||
      (storedDraftRevision === draftRevision && !sameDraft)
    ) {
      return "conflict";
    }
    rememberDraftAttempt(storage, target.key, storeSessionKey, draftRevision);
    store.sessions[storeSessionKey] = {
      ...(captured.awaitingDefaults && !storeSessionKey.startsWith(CHAT_DRAFT_PREFIX)
        ? { awaitingDefaults: true as const }
        : {}),
      draft: draft || undefined,
      draftMentions: mentions,
      ...storeGoalDraft(goalMode),
      ...(replyTarget ? { replyTarget: { ...replyTarget } } : {}),
      draftRevision,
      draftAttachmentVersion: attachmentVersion,
      ...(session?.queue?.length ? { queue: session.queue } : {}),
      updatedAt: Date.now(),
    };
    writeStore(storage, target, store);
    const persisted = readStore(storage, target).sessions[storeSessionKey];
    if (
      persisted?.draftRevision === draftRevision &&
      (persisted.draft ?? "") === draft &&
      matchesDraftMetadata(persisted)
    ) {
      notifyDraftPresence({ ...session, draft: storedDraft }, { draft, goalMode, replyTarget });
      if (
        !incognito &&
        isChatComposerOwnerCurrent(state, owner) &&
        isIncognitoComposerScope(state, captured.scope)
      ) {
        loadCapturedChatComposerState(state, captured.scope);
      }
      return "persisted";
    }
    return (persisted?.draftRevision ?? 0) >= draftRevision ? "conflict" : "storage-failed";
  } catch {
    return "storage-failed";
  }
}

export function persistChatComposerState(
  state: ChatComposerPersistenceState,
  sessionKey: string = state.sessionKey,
  options: ChatComposerPersistOptions = {},
): boolean {
  return (
    persistCapturedChatComposerStateResult(
      state,
      {
        scope: resolveChatDraftScope(state, sessionKey, options.agentId),
        awaitingDefaults: !hasUiSessionDefaults(state),
      },
      options,
    ) === "persisted"
  );
}
