import type { DurableComposerDraftScope } from "../../lib/chat/composer-draft-store.runtime.ts";
import { nextDraftRevision } from "../../lib/chat/outbox-store-draft-state.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import { resolveUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import { releaseChatAttachmentPayloads } from "./attachment-payload-store.ts";
import { replaceChatOutboxQueue } from "./chat-outbox-queue.ts";
import {
  loadChatComposerState,
  loadCapturedChatComposerState,
  markChatComposerEdit,
  persistCapturedChatComposerStateResult,
  persistChatComposerState,
} from "./composer-draft-storage.ts";
import { chatAttachmentDraftSignature, normalizeChatComposerDraft } from "./composer-draft.ts";
import { reportChatComposerDraftStorageError } from "./composer-persistence-feedback.ts";
import { captureChatComposerDraftSnapshot } from "./composer-persistence-snapshot.ts";
import {
  captureChatComposerOwner,
  resolveChatComposerDurableScope,
  isChatComposerOwnerCurrent,
  isIncognitoComposerScope,
  type ChatComposerPersistenceState,
  type DurableChatComposerPersistenceState,
  type ChatComposerDraftSnapshot,
  type RestoreOptions,
  type ChatComposerPersistResult,
  type ChatComposerPersistStatus,
} from "./composer-persistence-state.ts";
import {
  DurableChatComposerPersistence,
  durableComposerScopeIdentity,
} from "./durable-composer-persistence.ts";

const CHAT_COMPOSER_DRAFT_PERSIST_DELAY_MS = 200;

function hasDraftInput(snapshot: ChatComposerDraftSnapshot | null) {
  return Boolean(
    snapshot?.chatMessage ||
    snapshot?.goalMode ||
    snapshot?.replyTarget ||
    snapshot?.attachments.length,
  );
}

export class ChatComposerPersistence {
  private timer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private ready = false;
  private pending: ChatComposerDraftSnapshot | null = null;
  private publishing = false;
  private lastPersisted: ChatComposerDraftSnapshot | null = null;
  private committedDraftRevision = 0;
  private latestDraftRevision = 0;
  private durableRestoreProtected = false;
  private unverifiedOwner: ReturnType<typeof captureChatComposerOwner> | null = null;
  private durableRetiredScopeKey = "";
  private forceDurableOwnerRestore = false;
  private readonly durablePersistence = new DurableChatComposerPersistence(
    (operation) => {
      const state = this.getState();
      if (!state) {
        return;
      }
      reportChatComposerDraftStorageError(state, operation);
    },
    () => this.persistChangedState(),
  );

  constructor(
    private readonly getState: () => DurableChatComposerPersistenceState | undefined,
    private readonly onRestored: () => void = () => {},
  ) {}

  get active(): boolean {
    return this.ready;
  }

  get durableScope() {
    const state = this.getState();
    return state ? this.resolveDurableScope(state) : null;
  }

  get presentationOwner() {
    return this.lastPersisted?.owner;
  }

  get restoring() {
    return this.durablePersistence.restoring;
  }

  get draftRevision(): number {
    return this.latestDraftRevision;
  }

  start() {
    const state = this.getState();
    if (!state) {
      return;
    }
    this.ready = true;
    if (this.deferPrivateRestore(state)) {
      return;
    }
    this.pending = null;
    const stored = this.adoptStoredBaseline(state);
    this.durableRestoreProtected =
      (state.chatAttachments?.length ?? 0) > 0 ||
      (stored?.draft ?? "") !== state.chatMessage ||
      JSON.stringify(stored?.mentions ?? []) !== JSON.stringify(state.chatMentions ?? []) ||
      JSON.stringify(stored?.goalMode ?? null) !==
        JSON.stringify(state.chatGoalDraftMode ?? null) ||
      JSON.stringify(stored?.replyTarget ?? null) !== JSON.stringify(state.chatReplyTarget ?? null);
    this.synchronizeDurablePersistence();
  }

  stop() {
    this.persistNow();
    this.ready = false;
    this.durablePersistence.resetRestoreScope();
    this.pending = null;
    this.clearTimer();
  }

  private deferPrivateRestore(state: DurableChatComposerPersistenceState) {
    return (
      !state.client?.recoveryScopeReady &&
      isIncognitoComposerScope(state, resolveUiConversationIdentity(state, state.sessionKey))
    );
  }

  restore(options: RestoreOptions = {}): boolean {
    const state = this.getState();
    if (
      !state ||
      (options.sessionKey !== undefined && options.sessionKey !== state.sessionKey) ||
      this.deferPrivateRestore(state)
    ) {
      return false;
    }
    const restored = this.adoptStoredBaseline(state, false, options);
    this.pending = null;
    this.clearTimer();
    this.durableRestoreProtected = false;
    this.onRestored();
    return Boolean(restored);
  }

  private adoptStoredBaseline(
    state: DurableChatComposerPersistenceState,
    useLatestAttempt = false,
    restore?: Pick<RestoreOptions, "preserveCurrent">,
  ) {
    if (restore) {
      state.chatMessage = normalizeChatComposerDraft(state.chatMessage);
    }
    const loaded = loadChatComposerState(state, state.sessionKey);
    const stored = loaded.snapshot;
    if (restore && stored) {
      if (
        !isIncognitoComposerScope(state, resolveUiConversationIdentity(state, state.sessionKey)) &&
        (!restore.preserveCurrent ||
          (!state.chatMessage && !state.chatGoalDraftMode && !state.chatReplyTarget))
      ) {
        state.chatMessage = stored.draft;
        state.chatMentions = stored.mentions;
        state.chatGoalDraftMode = stored.goalMode ?? null;
        state.chatReplyTarget = stored.replyTarget ?? null;
      }
      if ((!restore.preserveCurrent && stored.queue.length > 0) || state.chatQueue.length === 0) {
        replaceChatOutboxQueue(state, stored.queue);
      }
    }
    this.durablePersistence.resetRestoreScope();
    const { revisions } = loaded;
    this.committedDraftRevision = revisions.committed;
    this.latestDraftRevision = revisions.latestAttempt;
    const revision = useLatestAttempt ? revisions.latestAttempt : revisions.committed;
    this.lastPersisted = this.snapshot(state, revision, revision, stored?.attachmentVersion);
    return stored;
  }

  schedule() {
    const state = this.getState();
    if (!this.ready || !state) {
      return;
    }
    const unchanged = this.isUnchanged(state);
    if (unchanged && !this.pending) {
      this.clearTimer();
      return;
    }
    if (!unchanged || !this.pending || !this.matchesCurrentContent(this.pending, state)) {
      this.pending = this.snapshotEdit(state);
      markChatComposerEdit(state, this.latestDraftRevision);
    }
    this.clearTimer();
    this.timer = globalThis.setTimeout(
      () => this.persistNow(),
      CHAT_COMPOSER_DRAFT_PERSIST_DELAY_MS,
    );
  }

  persistNow() {
    const state = this.getState();
    if (!this.ready || !state || this.publishing) {
      return;
    }
    let snapshot = this.pending;
    if (!snapshot) {
      if (this.isUnchanged(state)) {
        return;
      }
      snapshot = this.snapshotEdit(state);
    }
    this.clearTimer();
    this.persistSnapshot(state, snapshot);
  }

  persistChangedState() {
    // Settle the old account’s already-captured durable input before replacing
    // presentation; never mint a new write from it under the incoming account.
    if (this.pending) {
      this.persistNow();
    }
    this.synchronizeDurablePersistence();
    this.persistNow();
  }

  scopeForRouteSwitch(): StoredChatOutboxScope | null {
    const state = this.getState();
    if (!state) {
      return null;
    }
    return (
      (this.pending ?? (this.isUnchanged(state) ? this.lastPersisted : null))?.scope ??
      resolveUiConversationIdentity(state, state.sessionKey)
    );
  }

  persistForRouteSwitchResult(): ChatComposerPersistResult {
    const state = this.getState();
    if (!state) {
      return { status: "persisted" };
    }
    let snapshot = this.pending;
    let enforceExpectedRevision = false;
    if (!snapshot && this.ready && this.isUnchanged(state)) {
      const baseline = this.lastPersisted!;
      if (!hasDraftInput(baseline)) {
        this.pending = null;
        this.clearTimer();
        return { status: "persisted" };
      }
      const { revisions, snapshot: stored } = loadCapturedChatComposerState(state, baseline.scope);
      const storedRevision = revisions.committed;
      if (
        baseline.attachments.length === 0 &&
        storedRevision === baseline.draftRevision &&
        stored?.draft === baseline.chatMessage &&
        JSON.stringify(stored?.mentions ?? []) === JSON.stringify(baseline.mentions ?? []) &&
        JSON.stringify(stored?.goalMode ?? null) === JSON.stringify(baseline.goalMode ?? null) &&
        JSON.stringify(stored?.replyTarget ?? null) === JSON.stringify(baseline.replyTarget ?? null)
      ) {
        this.pending = null;
        this.clearTimer();
        return { status: "persisted" };
      }
      if (
        storedRevision !== baseline.draftRevision ||
        Boolean(stored?.draft || stored?.goalMode || stored?.replyTarget)
      ) {
        return { status: "conflict" };
      }
      // A newer failed attempt still represents newer pane input. An
      // untouched pane must not mint a later revision for its stale draft and
      // fence that edit out merely because retention evicted the stored row.
      if (revisions.latestAttempt > baseline.draftRevision) {
        return { status: "conflict" };
      }
      snapshot = {
        ...baseline,
        expectedDraftRevision: storedRevision,
        draftRevision: nextDraftRevision(
          Math.max(storedRevision, revisions.latestAttempt, this.latestDraftRevision),
        ),
      };
      this.latestDraftRevision = snapshot.draftRevision;
      enforceExpectedRevision = true;
    } else if (
      !snapshot &&
      !this.ready &&
      !normalizeChatComposerDraft(state.chatMessage) &&
      !state.chatGoalDraftMode &&
      !state.chatReplyTarget
    ) {
      this.pending = null;
      this.clearTimer();
      return { status: "persisted" };
    }
    snapshot ??= this.snapshotEdit(state);
    this.latestDraftRevision = Math.max(this.latestDraftRevision, snapshot.draftRevision);
    this.clearTimer();
    return this.persistSnapshot(state, snapshot, enforceExpectedRevision);
  }

  private persistSnapshot(
    state: DurableChatComposerPersistenceState,
    pending: ChatComposerDraftSnapshot,
    enforceExpectedRevision = false,
  ): ChatComposerPersistResult {
    let snapshot = pending;
    this.pending = snapshot;
    if (snapshot.incognito && !state.client?.recoveryScopeReady) {
      return { status: "conflict" };
    }
    if (snapshot.owner === this.unverifiedOwner) {
      if (!state.client?.recoveryScopeReady || snapshot.owner.client !== state.client) {
        return { status: "conflict" };
      }
      const current = this.snapshot(state, snapshot.draftRevision, snapshot.expectedDraftRevision);
      if (
        snapshot.incognito ||
        !current.durable ||
        current.owner.gatewayOwner !== snapshot.owner.gatewayOwner ||
        current.scope.sessionKey !== snapshot.scope.sessionKey ||
        current.scope.agentId !== snapshot.scope.agentId ||
        !this.matchesCurrentContent(snapshot, state) ||
        !isChatComposerOwnerCurrent(state, current.owner)
      ) {
        return { status: "conflict" };
      }
      snapshot = current;
      this.pending = current;
    }
    this.publishing = true;
    let status: ChatComposerPersistStatus;
    try {
      // A pending snapshot may outlive its authenticated owner. Settle its
      // durable write without publishing into another owner's tab metadata.
      status = isChatComposerOwnerCurrent(state, snapshot.owner)
        ? persistCapturedChatComposerStateResult(state, snapshot, {
            draft: snapshot.chatMessage,
            mentions: snapshot.mentions,
            goalMode: snapshot.goalMode ?? null,
            replyTarget: snapshot.replyTarget ?? null,
            draftRevision: snapshot.draftRevision,
            attachmentVersion: snapshot.durable?.attachmentVersion,
            ...(enforceExpectedRevision
              ? { expectedDraftRevision: snapshot.expectedDraftRevision }
              : {}),
          })
        : "persisted";
    } finally {
      this.publishing = false;
    }
    if (snapshot.durable) {
      if (
        snapshot.incognito ||
        (isChatComposerOwnerCurrent(state, snapshot.owner) &&
          isIncognitoComposerScope(state, snapshot.scope))
      ) {
        this.retireDurableScope(snapshot.durable.scope, snapshot.draftRevision);
      } else {
        void this.durablePersistence.persist(snapshot.durable);
      }
    }
    if (status === "persisted" && this.pending === snapshot) {
      this.pending = null;
      this.committedDraftRevision = snapshot.draftRevision;
      this.latestDraftRevision = Math.max(this.latestDraftRevision, snapshot.draftRevision);
      this.lastPersisted = snapshot;
      return { status };
    }
    if (status === "storage-failed") {
      return {
        status,
        expectedDraftRevision: snapshot.expectedDraftRevision,
        draftRevision: snapshot.draftRevision,
      };
    }
    return { status };
  }

  private clearTimer() {
    if (this.timer === null) {
      return;
    }
    globalThis.clearTimeout(this.timer);
    this.timer = null;
  }

  private isUnchanged(state: ChatComposerPersistenceState): boolean {
    const last = this.lastPersisted;
    // Authentication unlocks durable restoration; it does not edit the draft.
    return Boolean(
      last &&
      last.sessionKey === state.sessionKey &&
      last.incognito === isIncognitoComposerScope(state, last.scope) &&
      this.matchesCurrentContent(last, state),
    );
  }

  private matchesCurrentContent(
    snapshot: ChatComposerDraftSnapshot,
    state: ChatComposerPersistenceState,
  ): boolean {
    return (
      chatAttachmentDraftSignature(
        snapshot.chatMessage,
        snapshot.attachments,
        snapshot.goalMode,
        snapshot.mentions,
        snapshot.replyTarget,
      ) === this.currentContentSignature(state, normalizeChatComposerDraft(state.chatMessage))
    );
  }

  private currentContentSignature(
    state: ChatComposerPersistenceState,
    text = state.chatMessage,
  ): string {
    return chatAttachmentDraftSignature(
      text,
      state.chatAttachments ?? [],
      state.chatGoalDraftMode,
      state.chatMentions,
      state.chatReplyTarget,
    );
  }

  private observeUnverifiedOwner(state: DurableChatComposerPersistenceState) {
    if (
      state.connected &&
      state.client &&
      !state.client.recoveryScopeReady &&
      !this.unverifiedOwner
    ) {
      const owner = captureChatComposerOwner(state);
      if (
        !state.client.recoveryScope &&
        !this.pending &&
        !this.lastPersisted?.draftRevision &&
        !hasDraftInput(this.lastPersisted)
      ) {
        this.lastPersisted &&= { ...this.lastPersisted, owner, durable: undefined };
      }
      this.unverifiedOwner = owner;
    }
    return this.unverifiedOwner;
  }

  private snapshotEdit(state: DurableChatComposerPersistenceState) {
    this.latestDraftRevision = nextDraftRevision(
      Math.max(this.latestDraftRevision, this.pending?.draftRevision ?? 0),
    );
    const snapshot = this.snapshot(state);
    const unverified = this.observeUnverifiedOwner(state);
    if (unverified) {
      snapshot.owner = unverified;
      snapshot.durable = undefined;
    }
    return snapshot;
  }

  private snapshot(
    state: DurableChatComposerPersistenceState,
    draftRevision: number = this.latestDraftRevision,
    expectedDraftRevision: number = this.committedDraftRevision,
    restoredAttachmentVersion?: string,
  ): ChatComposerDraftSnapshot {
    const snapshot = captureChatComposerDraftSnapshot(
      state,
      this.resolveDurableScope(state),
      draftRevision,
      expectedDraftRevision,
      this.lastPersisted,
      restoredAttachmentVersion,
    );
    const last = this.lastPersisted;
    if (state.connected && !state.client?.recoveryScopeReady && last?.owner.recoveryScope) {
      snapshot.owner = last.owner;
    }
    return snapshot;
  }

  private resolveDurableScope(state: DurableChatComposerPersistenceState) {
    const scope = resolveUiConversationIdentity(state, state.sessionKey);
    if (isIncognitoComposerScope(state, scope)) {
      return null;
    }
    return resolveChatComposerDurableScope(state, scope);
  }

  private retireDurableScope(scope: DurableComposerDraftScope, revision: number) {
    const scopeKey = durableComposerScopeIdentity(scope);
    if (this.durableRetiredScopeKey !== scopeKey) {
      this.durableRetiredScopeKey = scopeKey;
      this.forceDurableOwnerRestore = false;
      this.durableRestoreProtected = false;
      void this.durablePersistence.retire(scope, revision);
    }
  }

  private synchronizeDurablePersistence() {
    const state = this.getState();
    if (!this.ready || !state || this.publishing) {
      return;
    }
    const unverified = this.observeUnverifiedOwner(state);
    const conversation = resolveUiConversationIdentity(state, state.sessionKey);
    const incognito = isIncognitoComposerScope(state, conversation);
    if (!state.client?.recoveryScopeReady && (unverified || incognito)) {
      return;
    }
    const scope = resolveChatComposerDurableScope(state, conversation);
    if (!scope) {
      return;
    }
    const previous = this.lastPersisted?.owner;
    const replaced = Boolean(
      (unverified &&
        (unverified.client !== state.client || unverified.gatewayOwner !== scope.gatewayOwner)) ||
      (previous?.recoveryScope &&
        (previous.gatewayOwner !== scope.gatewayOwner ||
          previous.recoveryScope !== scope.recoveryScope)),
    );
    if (!incognito) {
      this.durableRetiredScopeKey = "";
    }
    if (this.pending?.owner !== unverified) {
      this.unverifiedOwner = null;
    }
    if (replaced) {
      releaseChatAttachmentPayloads(state.chatAttachments);
      state.chatMessage = "";
      state.chatMentions = [];
      state.chatGoalDraftMode = null;
      state.chatReplyTarget = null;
      state.chatAttachments = [];
      this.unverifiedOwner = null;
      this.pending = null;
      this.lastPersisted = null;
      this.durableRestoreProtected = false;
    }
    if (incognito) {
      if (
        !this.isUnchanged(state) ||
        (this.lastPersisted && !isChatComposerOwnerCurrent(state, this.lastPersisted.owner))
      ) {
        loadCapturedChatComposerState(state, conversation);
      }
      this.retireDurableScope(scope, this.latestDraftRevision);
      if (unverified || replaced || !previous?.recoveryScope) {
        this.unverifiedOwner = null;
        this.pending = null;
        this.lastPersisted = this.snapshot(state);
        this.onRestored();
      }
      return;
    }
    if (replaced || (unverified && !previous?.recoveryScope && !this.pending)) {
      this.adoptStoredBaseline(state, true, { preserveCurrent: !replaced });
      this.forceDurableOwnerRestore = replaced && (!unverified || this.latestDraftRevision > 0);
      this.onRestored();
    }
    if (this.durableRestoreProtected) {
      this.durableRestoreProtected = false;
      const snapshot = this.snapshot(state, nextDraftRevision(this.latestDraftRevision));
      this.latestDraftRevision = snapshot.draftRevision;
      this.persistSnapshot(state, snapshot);
      return;
    }
    this.durablePersistence.restore(
      scope,
      () => {
        const baseline = this.snapshot(state);
        return {
          latestRevision: this.forceDurableOwnerRestore ? 0 : this.latestDraftRevision,
          attachmentVersion: baseline.durable?.attachmentVersion,
          signature: this.currentContentSignature(state),
          onCurrentWins: (storedRevision) => {
            this.forceDurableOwnerRestore = false;
            // Retry an actual local edit, including a clear, not a snapshot adopted on restore.
            const last = this.lastPersisted;
            const retryLocalEdit =
              last?.draftRevision === baseline.draftRevision &&
              last.draftRevision > last.expectedDraftRevision &&
              isChatComposerOwnerCurrent(state, last.owner) &&
              this.isUnchanged(state);
            if (
              baseline.durable &&
              (retryLocalEdit ||
                state.chatMessage ||
                state.chatGoalDraftMode ||
                state.chatReplyTarget ||
                (state.chatAttachments?.length ?? 0) > 0)
            ) {
              void this.durablePersistence.persist({
                ...baseline.durable,
                expectedRevision: storedRevision,
              });
            }
          },
        };
      },
      () => ({
        scope: this.resolveDurableScope(state),
        signature: this.currentContentSignature(state),
        revision: this.forceDurableOwnerRestore ? 0 : this.latestDraftRevision,
      }),
      (draft) => {
        const forceOwnerRestore = this.forceDurableOwnerRestore;
        this.forceDurableOwnerRestore = false;
        const displaced = state.chatAttachments ?? [];
        const newerCaption = !forceOwnerRestore && draft.revision < this.latestDraftRevision;
        if (!newerCaption) {
          state.chatMessage = normalizeChatComposerDraft(draft.text);
          state.chatMentions = draft.mentions;
          state.chatGoalDraftMode = draft.goalMode ?? null;
          state.chatReplyTarget = draft.replyTarget ?? null;
        }
        state.chatAttachments = draft.attachments;
        releaseChatAttachmentPayloads(displaced);
        const adoptedRevision = forceOwnerRestore
          ? nextDraftRevision(Math.max(this.latestDraftRevision, draft.revision))
          : Math.max(this.latestDraftRevision, draft.revision);
        // Storage presence notifications synchronously invalidate every pane. Adopt
        // the complete restored draft before they can schedule another write.
        this.committedDraftRevision = adoptedRevision;
        this.latestDraftRevision = adoptedRevision;
        this.lastPersisted = this.snapshot(
          state,
          adoptedRevision,
          adoptedRevision,
          draft.attachmentVersion,
        );
        persistChatComposerState(state, state.sessionKey, {
          agentId: resolveUiConversationIdentity(state, state.sessionKey).agentId,
          draft: state.chatMessage,
          mentions: state.chatMentions,
          goalMode: state.chatGoalDraftMode,
          replyTarget: state.chatReplyTarget,
          draftRevision: adoptedRevision,
          attachmentVersion: draft.attachmentVersion,
        });
        if ((forceOwnerRestore || newerCaption) && this.lastPersisted.durable) {
          void this.durablePersistence.persist({
            ...this.lastPersisted.durable,
            expectedRevision: draft.revision,
          });
        }
        this.onRestored();
      },
    );
  }
}
