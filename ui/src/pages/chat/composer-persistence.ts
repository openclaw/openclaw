import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import type { DurableComposerDraftScope } from "../../lib/chat/composer-draft-store.runtime.ts";
import {
  loadDurableComposerStore,
  readDurableComposerDraft,
} from "../../lib/chat/composer-draft-store.ts";
import { updateHumanMentions } from "../../lib/chat/human-mentions.ts";
import {
  captureDraftRevisionFence,
  nextDraftRevision,
} from "../../lib/chat/outbox-store-draft-state.ts";
import {
  type StoredChatOutboxScope,
  storedChatOutboxScopeKey,
} from "../../lib/chat/outbox-store-scope.ts";
import { storageTargetForComposer } from "../../lib/chat/outbox-store.ts";
import {
  hasUiSessionDefaults,
  resolveStoredUiConversationIdentity,
} from "../../lib/sessions/session-key.ts";
import { getSafeSessionStorage } from "../../local-storage.ts";
import {
  getChatAttachmentDataUrl,
  releaseChatAttachmentPayloads,
} from "./attachment-payload-store.ts";
import { replaceChatOutboxQueue } from "./chat-outbox-queue.ts";
import type {
  ComposerDictationRecoveryTarget,
  DictationDraftResult,
} from "./composer-dictation-recovery.ts";
import {
  draftMetadata,
  loadChatComposerState,
  loadCapturedChatComposerState,
  markChatComposerEdit,
  persistCapturedChatComposerStateResult,
} from "./composer-draft-storage.ts";
import {
  chatAttachmentDraftSignature,
  goalEditDrafts,
  normalizeChatComposerDraft,
} from "./composer-draft.ts";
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
  type StoredChatComposerSnapshot,
} from "./composer-persistence-state.ts";
import {
  DurableChatComposerPersistence,
  durableComposerScopeIdentity,
  writeDurableComposerSnapshot,
} from "./durable-composer-persistence.ts";
import {
  chatDraftForPersistence,
  resetChatInputHistoryNavigation,
  submittedChatInputRecall,
} from "./input-history.ts";

const CHAT_COMPOSER_DRAFT_PERSIST_DELAY_MS = 200;

function matchesStoredMetadata(
  stored: StoredChatComposerSnapshot | null,
  mentions: ChatComposerPersistenceState["chatMentions"],
  goalMode: ChatComposerPersistenceState["chatGoalDraftMode"],
  replyTarget: ChatComposerPersistenceState["chatReplyTarget"],
) {
  return (
    draftMetadata(stored?.mentions, stored?.goalMode, stored?.replyTarget) ===
    draftMetadata(mentions, goalMode, replyTarget)
  );
}

function matchesStoredDraft(
  stored: StoredChatComposerSnapshot | null,
  revision: number,
  captured: ChatComposerDraftSnapshot,
) {
  return (
    revision === captured.draftRevision &&
    stored?.draft === captured.chatMessage &&
    matchesStoredMetadata(stored, captured.mentions, captured.goalMode, captured.replyTarget)
  );
}

function sameRestoredFiles(current: readonly ChatAttachment[], saved: readonly ChatAttachment[]) {
  return (
    current.length === saved.length &&
    current.every((file, index) => {
      const source = saved[index]!;
      const bytes = getChatAttachmentDataUrl(file);
      return (
        bytes !== null &&
        bytes === getChatAttachmentDataUrl(source) &&
        chatAttachmentDraftSignature("", [{ ...file, id: source.id }]) ===
          chatAttachmentDraftSignature("", [source]) &&
        JSON.stringify(file.workContext) === JSON.stringify(source.workContext)
      );
    })
  );
}

function hasDraftInput(snapshot: ChatComposerDraftSnapshot | null) {
  return Boolean(
    snapshot?.chatMessage ||
    snapshot?.goalMode ||
    snapshot?.replyTarget ||
    snapshot?.attachments.length,
  );
}

function writeTabSnapshot(
  state: ChatComposerPersistenceState,
  snapshot: ChatComposerDraftSnapshot,
  attachmentVersion: string | undefined,
  expectedDraftRevision?: number,
) {
  return persistCapturedChatComposerStateResult(state, snapshot, {
    draft: snapshot.chatMessage,
    mentions: snapshot.mentions,
    goalMode: snapshot.goalMode,
    replyTarget: snapshot.replyTarget,
    draftRevision: snapshot.draftRevision,
    attachmentVersion,
    expectedDraftRevision,
  });
}

export class ChatComposerPersistence {
  #timer: ReturnType<typeof globalThis.setTimeout> | null = null;
  #ready = false;
  #pending: ChatComposerDraftSnapshot | null = null;
  #publishing = false;
  #lastPersisted: ChatComposerDraftSnapshot | null = null;
  #committedDraftRevision = 0;
  #latestDraftRevision = 0;
  #durableRestoreProtected = false;
  #unverifiedOwner: ReturnType<typeof captureChatComposerOwner> | null = null;
  #durableRetiredScopeKey = "";
  #forceDurableOwnerRestore = false;
  readonly #durablePersistence = new DurableChatComposerPersistence(
    (operation) => {
      const state = this.#getState();
      if (!state) {
        return;
      }
      reportChatComposerDraftStorageError(state, operation);
    },
    () => this.persistChangedState(),
  );

  readonly #getState: () => DurableChatComposerPersistenceState | undefined;
  readonly #onRestored: () => void;

  constructor(
    getState: () => DurableChatComposerPersistenceState | undefined,
    onRestored: () => void = () => {},
  ) {
    this.#getState = getState;
    this.#onRestored = onRestored;
  }

  get active(): boolean {
    return this.#ready;
  }

  get durableScope() {
    const state = this.#getState();
    return state ? this.#resolveDurableScope(state) : null;
  }

  get presentationOwner() {
    return this.#lastPersisted?.owner;
  }

  get initialRead() {
    return this.#durablePersistence.initialRead;
  }

  get restoring(): Promise<void> {
    return this.#durablePersistence.restoring;
  }

  get draftRevision(): number {
    return this.#latestDraftRevision;
  }

  captureSubmittedDraft(files: readonly ChatAttachment[]) {
    const state = this.#getState();
    const captured = this.#pending ?? this.#lastPersisted;
    if (!this.#ready || !state || !captured || !this.#isUnchanged(state, captured)) {
      return undefined;
    }
    const recalled = Boolean(submittedChatInputRecall(state));
    const current = captureDraftRevisionFence(
      getSafeSessionStorage() ?? state,
      storageTargetForComposer(state).key,
      storedChatOutboxScopeKey(captured.scope),
      captured.draftRevision,
    );
    const durable = captured.durable;
    const matches = (pane: ChatComposerPersistence) => {
      const live = pane.#getState();
      const baseline = pane.#lastPersisted;
      return (
        durable &&
        pane.active &&
        live &&
        isChatComposerOwnerCurrent(live, captured.owner) &&
        pane.#latestDraftRevision === captured.draftRevision &&
        baseline?.durable &&
        baseline.durable.attachmentVersion === durable.attachmentVersion &&
        (baseline.durable.writeId === durable.writeId ||
          baseline.attachments.every((file, index) => file === captured.attachments[index])) &&
        pane.#isUnchanged(live, baseline) &&
        live.chatMessage === captured.chatMessage &&
        !submittedChatInputRecall(live) &&
        sameRestoredFiles(live.chatAttachments ?? [], files)
      );
    };
    return {
      recalled,
      current,
      matchesRestored: (pane?: ChatComposerPersistence) => pane && current() && matches(pane),
      clearStored: async (
        sent: { replyTarget: boolean; keepReferences: boolean },
        resolveReplacement: () => ChatComposerPersistence | undefined,
        owner: ChatComposerPersistenceState,
        canRecover: () => boolean,
      ) => {
        if (!durable || captured.incognito) {
          return;
        }
        const store = await loadDurableComposerStore().catch(() => undefined);
        const owned = () =>
          current() && canRecover() && isChatComposerOwnerCurrent(owner, captured.owner);
        if (!store || !owned()) {
          return;
        }
        const before = resolveReplacement();
        if (before) {
          await before.restoring;
        }
        const live = resolveReplacement();
        if (!owned() || (live && !matches(live))) {
          return;
        }
        const { snapshot: saved, revisions } = loadCapturedChatComposerState(owner, captured.scope);
        if (
          saved?.attachmentVersion !== durable.attachmentVersion ||
          !matchesStoredDraft(saved, revisions.committed, captured)
        ) {
          return;
        }
        const cleared = await store.retireSubmittedComposerDraft(
          durable,
          captured.draftRevision,
          recalled ? sent : undefined,
        );
        if (!cleared) {
          return;
        }
        const after = resolveReplacement();
        if (after && after !== live) {
          await after.restoring;
        }
        if (
          !owned() ||
          persistCapturedChatComposerStateResult(owner, captured, cleared) !== "persisted"
        ) {
          return;
        }
        const pane = resolveReplacement();
        if (pane && matches(pane)) {
          pane.#durablePersistence.resetRestoreScope();
          pane.#synchronizeDurablePersistence();
          await pane.restoring;
        }
      },
    };
  }

  dictationRecovery(
    sessionId: string,
    eligible: () => boolean,
  ): ComposerDictationRecoveryTarget | undefined {
    const scope = this.durableScope;
    if (!scope || !this.#ready) {
      return undefined;
    }
    const identity = durableComposerScopeIdentity(scope);
    const isCurrent = () => {
      const active = this.durableScope;
      return (
        this.#ready &&
        eligible() &&
        active !== null &&
        durableComposerScopeIdentity(active) === identity
      );
    };
    return {
      sessionId,
      scopeIdentity: identity,
      list: async () => {
        const result = await readDurableComposerDraft(scope);
        return isCurrent() && result.status !== "storage-failed"
          ? (result.pendingDictationIds ?? [])
          : [];
      },
      track: async (id, canTrack) => {
        const { updatePendingComposerDictation } = await loadDurableComposerStore();
        return (
          (
            await updatePendingComposerDictation(scope, {
              add: id,
              isCurrent: () => isCurrent() && canTrack(),
            })
          ).status === "persisted"
        );
      },
      discard: async (id) => {
        const { updatePendingComposerDictation } = await loadDurableComposerStore();
        return (await updatePendingComposerDictation(scope, { remove: id })).status === "persisted";
      },
      commit: (id, prepare, canApply) =>
        this.#commitDictation(id, prepare, () => isCurrent() && canApply()),
    };
  }

  async #commitDictation(
    recordingId: string,
    prepare: (draft: string) => string | undefined,
    canApply: () => boolean,
  ): Promise<DictationDraftResult> {
    await this.restoring;
    const state = this.#getState();
    if (!state || !canApply() || this.#publishing) {
      return undefined;
    }
    this.persistNow();
    const text = prepare(normalizeChatComposerDraft(state.chatMessage));
    if (text === undefined) {
      return undefined;
    }
    const revision = this.#latestDraftRevision;
    const snapshot = this.#snapshot(state, nextDraftRevision(revision));
    const durable = snapshot.durable;
    if (!durable || !isChatComposerOwnerCurrent(state, snapshot.owner)) {
      return undefined;
    }
    const signature = this.#currentContentSignature(state);
    const current = () =>
      canApply() &&
      this.#latestDraftRevision === revision &&
      this.#currentContentSignature(state) === signature;
    snapshot.chatMessage = durable.text = normalizeChatComposerDraft(text);
    snapshot.mentions = durable.mentions = updateHumanMentions(
      state.chatMessage,
      durable.text,
      state.chatMentions,
    );
    const { result, payloadUnavailable } = await writeDurableComposerSnapshot({
      ...durable,
      expectedWriteId: durable.expectedRevision ? this.#lastPersisted?.durable?.writeId : undefined,
      consumeDictation: { recordingId, isCurrent: current },
    });
    if (result.status === "dictation-missing") {
      return "handled";
    }
    if (result.status === "conflict") {
      if (current()) {
        this.#durablePersistence.resetRestoreScope();
        this.#synchronizeDurablePersistence({ dictationConflict: true });
      }
      return undefined;
    }
    if (result.status !== "persisted" && result.status !== "payload-too-large") {
      reportChatComposerDraftStorageError(state, "save");
      return undefined;
    }
    if (payloadUnavailable || result.status === "payload-too-large") {
      reportChatComposerDraftStorageError(state, "save");
    }
    if (!current()) {
      return "handled";
    }
    resetChatInputHistoryNavigation(state);
    state.chatMessage = snapshot.chatMessage;
    state.chatMentions = snapshot.mentions;
    this.#latestDraftRevision = this.#committedDraftRevision = snapshot.draftRevision;
    this.#lastPersisted = snapshot;
    writeTabSnapshot(state, snapshot, durable.attachmentVersion);
    this.#onRestored();
    return "saved";
  }

  start(stagedRevision?: number) {
    const state = this.#getState();
    if (!state) {
      return;
    }
    this.#ready = true;
    if (this.#deferPrivateRestore(state)) {
      return;
    }
    this.#pending = null;
    const stored = this.#adoptStoredBaseline(state);
    const draft = chatDraftForPersistence(state);
    const hasFiles = Boolean(state.chatAttachments?.length);
    const stagedFiles =
      hasFiles &&
      stagedRevision === this.#committedDraftRevision &&
      state.client?.recoveryScopeReady === true &&
      Boolean(stored?.attachmentVersion);
    this.#durableRestoreProtected =
      (hasFiles && !stagedFiles) ||
      (stored?.draft ?? "") !== draft.chatMessage ||
      !matchesStoredMetadata(
        stored,
        draft.chatMentions,
        state.chatGoalDraftMode,
        state.chatReplyTarget,
      );
    this.#synchronizeDurablePersistence({ stagedFiles });
  }

  stop() {
    this.persistNow();
    this.#ready = false;
    this.#durablePersistence.resetRestoreScope();
    this.#pending = null;
    this.#clearTimer();
  }

  #deferPrivateRestore(state: DurableChatComposerPersistenceState) {
    return (
      !state.client?.recoveryScopeReady &&
      isIncognitoComposerScope(state, resolveStoredUiConversationIdentity(state, state.sessionKey))
    );
  }

  restore(options: RestoreOptions = {}): boolean {
    const state = this.#getState();
    if (
      !state ||
      (options.sessionKey !== undefined && options.sessionKey !== state.sessionKey) ||
      this.#deferPrivateRestore(state)
    ) {
      return false;
    }
    const restored = this.#adoptStoredBaseline(state, false, options);
    this.#pending = null;
    this.#clearTimer();
    this.#durableRestoreProtected = false;
    this.#onRestored();
    return Boolean(restored);
  }

  #adoptStoredBaseline(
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
        !isIncognitoComposerScope(
          state,
          resolveStoredUiConversationIdentity(state, state.sessionKey),
        ) &&
        (!restore.preserveCurrent ||
          (!state.chatMessage && !state.chatGoalDraftMode && !state.chatReplyTarget))
      ) {
        resetChatInputHistoryNavigation(state);
        state.chatMessage = stored.draft;
        state.chatMentions = stored.mentions;
        state.chatGoalDraftMode = stored.goalMode ?? null;
        state.chatReplyTarget = stored.replyTarget ?? null;
      }
      if ((!restore.preserveCurrent && stored.queue.length > 0) || state.chatQueue.length === 0) {
        replaceChatOutboxQueue(state, stored.queue);
      }
    }
    this.#durablePersistence.resetRestoreScope();
    const { revisions } = loaded;
    this.#committedDraftRevision = revisions.committed;
    this.#latestDraftRevision = revisions.latestAttempt;
    const revision = useLatestAttempt ? revisions.latestAttempt : revisions.committed;
    this.#lastPersisted = this.#snapshot(state, revision, revision, stored?.attachmentVersion);
    return stored;
  }

  schedule() {
    const state = this.#getState();
    if (!this.#ready || !state) {
      return;
    }
    const unchanged = this.#isUnchanged(state);
    if (unchanged && !this.#pending) {
      this.#clearTimer();
      return;
    }
    if (!unchanged || !this.#pending || !this.#matchesCurrentContent(this.#pending, state)) {
      this.#pending = this.#snapshotEdit(state);
      markChatComposerEdit(state, this.#latestDraftRevision);
    }
    this.#clearTimer();
    this.#timer = globalThis.setTimeout(
      () => this.persistNow(),
      CHAT_COMPOSER_DRAFT_PERSIST_DELAY_MS,
    );
  }

  persistNow() {
    const state = this.#getState();
    if (!this.#ready || !state || this.#publishing) {
      return;
    }
    let snapshot = this.#pending;
    if (!snapshot) {
      if (this.#isUnchanged(state)) {
        return;
      }
      snapshot = this.#snapshotEdit(state);
    }
    this.#clearTimer();
    this.#persistSnapshot(state, snapshot);
  }

  persistChangedState(source: "composer" | "run" = "composer") {
    if (source === "run" && this.#timer !== null && this.#pending) {
      const state = this.#getState();
      const scope = state && resolveStoredUiConversationIdentity(state, state.sessionKey);
      if (
        state &&
        scope &&
        scope.sessionKey === this.#pending.scope.sessionKey &&
        scope.agentId === this.#pending.scope.agentId &&
        this.#pending.awaitingDefaults === !hasUiSessionDefaults(state) &&
        isChatComposerOwnerCurrent(state, this.#pending.owner) &&
        this.#isUnchanged(state, this.#pending)
      ) {
        return;
      }
    }
    if (this.#pending) {
      this.persistNow();
    }
    this.#synchronizeDurablePersistence();
    this.persistNow();
  }

  scopeForRouteSwitch(): StoredChatOutboxScope | null {
    const state = this.#getState();
    if (!state) {
      return null;
    }
    return (
      (this.#pending ?? (this.#isUnchanged(state) ? this.#lastPersisted : null))?.scope ??
      resolveStoredUiConversationIdentity(state, state.sessionKey)
    );
  }

  persistForRouteSwitchResult(): ChatComposerPersistResult {
    const state = this.#getState();
    if (!state) {
      return { status: "persisted" };
    }
    let snapshot = this.#pending;
    let enforceExpectedRevision = false;
    if (!snapshot && this.#ready && this.#isUnchanged(state)) {
      const baseline = this.#lastPersisted!;
      if (!hasDraftInput(baseline)) {
        this.#pending = null;
        this.#clearTimer();
        return { status: "persisted" };
      }
      const { revisions, snapshot: stored } = loadCapturedChatComposerState(state, baseline.scope);
      const storedRevision = revisions.committed;
      if (
        baseline.attachments.length === 0 &&
        matchesStoredDraft(stored, storedRevision, baseline)
      ) {
        this.#pending = null;
        this.#clearTimer();
        return { status: "persisted" };
      }
      if (
        storedRevision !== baseline.draftRevision ||
        Boolean(stored?.draft || stored?.goalMode || stored?.replyTarget)
      ) {
        return { status: "conflict" };
      }
      if (revisions.latestAttempt > baseline.draftRevision) {
        return { status: "conflict" };
      }
      snapshot = {
        ...baseline,
        expectedDraftRevision: storedRevision,
        draftRevision: nextDraftRevision(
          Math.max(storedRevision, revisions.latestAttempt, this.#latestDraftRevision),
        ),
      };
      this.#latestDraftRevision = snapshot.draftRevision;
      enforceExpectedRevision = true;
    } else if (
      !snapshot &&
      !this.#ready &&
      !normalizeChatComposerDraft(state.chatMessage) &&
      !state.chatGoalDraftMode &&
      !state.chatReplyTarget
    ) {
      this.#pending = null;
      this.#clearTimer();
      return { status: "persisted" };
    }
    snapshot ??= this.#snapshotEdit(state);
    this.#latestDraftRevision = Math.max(this.#latestDraftRevision, snapshot.draftRevision);
    this.#clearTimer();
    return this.#persistSnapshot(state, snapshot, enforceExpectedRevision);
  }

  #persistSnapshot(
    state: DurableChatComposerPersistenceState,
    pending: ChatComposerDraftSnapshot,
    enforceExpectedRevision = false,
  ): ChatComposerPersistResult {
    let snapshot = pending;
    this.#pending = snapshot;
    if (snapshot.incognito && !state.client?.recoveryScopeReady) {
      return { status: "conflict" };
    }
    if (snapshot.owner === this.#unverifiedOwner) {
      if (!state.client?.recoveryScopeReady || snapshot.owner.client !== state.client) {
        return { status: "conflict" };
      }
      const current = this.#snapshot(state, snapshot.draftRevision, snapshot.expectedDraftRevision);
      if (
        snapshot.incognito ||
        !current.durable ||
        current.owner.gatewayOwner !== snapshot.owner.gatewayOwner ||
        current.scope.sessionKey !== snapshot.scope.sessionKey ||
        current.scope.agentId !== snapshot.scope.agentId ||
        !this.#matchesCurrentContent(snapshot, state) ||
        !isChatComposerOwnerCurrent(state, current.owner)
      ) {
        return { status: "conflict" };
      }
      snapshot = current;
      this.#pending = current;
    }
    this.#publishing = true;
    let status: ChatComposerPersistStatus;
    try {
      status = isChatComposerOwnerCurrent(state, snapshot.owner)
        ? writeTabSnapshot(
            state,
            snapshot,
            snapshot.durable?.attachmentVersion,
            enforceExpectedRevision ? snapshot.expectedDraftRevision : undefined,
          )
        : "persisted";
    } finally {
      this.#publishing = false;
    }
    if (snapshot.durable) {
      if (
        snapshot.incognito ||
        (isChatComposerOwnerCurrent(state, snapshot.owner) &&
          isIncognitoComposerScope(state, snapshot.scope))
      ) {
        this.#retireDurableScope(snapshot.durable.scope, snapshot.draftRevision);
      } else {
        void this.#durablePersistence.persist(snapshot.durable);
      }
    }
    if (status === "persisted" && this.#pending === snapshot) {
      this.#pending = null;
      this.#committedDraftRevision = snapshot.draftRevision;
      this.#latestDraftRevision = Math.max(this.#latestDraftRevision, snapshot.draftRevision);
      this.#lastPersisted = snapshot;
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

  #clearTimer() {
    if (this.#timer === null) {
      return;
    }
    globalThis.clearTimeout(this.#timer);
    this.#timer = null;
  }

  #isUnchanged(state: ChatComposerPersistenceState, last = this.#lastPersisted): boolean {
    return Boolean(
      last &&
      last.sessionKey === state.sessionKey &&
      last.incognito === isIncognitoComposerScope(state, last.scope) &&
      this.#matchesCurrentContent(last, state),
    );
  }

  #matchesCurrentContent(
    snapshot: ChatComposerDraftSnapshot,
    state: ChatComposerPersistenceState,
  ): boolean {
    const draft = chatDraftForPersistence(state);
    return (
      chatAttachmentDraftSignature(
        snapshot.chatMessage,
        snapshot.attachments,
        snapshot.goalMode,
        snapshot.mentions,
        snapshot.replyTarget,
      ) ===
      this.#currentContentSignature(
        state,
        normalizeChatComposerDraft(draft.chatMessage),
        draft.chatMentions ?? [],
      )
    );
  }

  #currentContentSignature(
    state: ChatComposerPersistenceState,
    text = state.chatMessage,
    mentions: ChatComposerPersistenceState["chatMentions"] = state.chatMentions,
  ): string {
    return chatAttachmentDraftSignature(
      text,
      state.chatAttachments ?? [],
      state.chatGoalDraftMode,
      mentions,
      state.chatReplyTarget,
    );
  }

  #observeUnverifiedOwner(state: DurableChatComposerPersistenceState) {
    if (
      state.connected &&
      state.client &&
      !state.client.recoveryScopeReady &&
      !this.#unverifiedOwner
    ) {
      const owner = captureChatComposerOwner(state);
      if (
        !state.client.recoveryScope &&
        !this.#pending &&
        !this.#lastPersisted?.draftRevision &&
        !hasDraftInput(this.#lastPersisted)
      ) {
        this.#lastPersisted &&= { ...this.#lastPersisted, owner, durable: undefined };
      }
      this.#unverifiedOwner = owner;
    }
    return this.#unverifiedOwner;
  }

  #snapshotEdit(state: DurableChatComposerPersistenceState) {
    this.#latestDraftRevision = nextDraftRevision(
      Math.max(this.#latestDraftRevision, this.#pending?.draftRevision ?? 0),
    );
    const snapshot = this.#snapshot(state);
    const unverified = this.#observeUnverifiedOwner(state);
    if (unverified) {
      snapshot.owner = unverified;
      snapshot.durable = undefined;
    }
    return snapshot;
  }

  #snapshot(
    state: DurableChatComposerPersistenceState,
    draftRevision: number = this.#latestDraftRevision,
    expectedDraftRevision: number = this.#committedDraftRevision,
    restoredAttachmentVersion?: string,
  ): ChatComposerDraftSnapshot {
    const snapshot = captureChatComposerDraftSnapshot(
      state,
      this.#resolveDurableScope(state),
      draftRevision,
      expectedDraftRevision,
      this.#lastPersisted,
      restoredAttachmentVersion,
    );
    const last = this.#lastPersisted;
    if (state.connected && !state.client?.recoveryScopeReady && last?.owner.recoveryScope) {
      snapshot.owner = last.owner;
    }
    if (
      snapshot.durable &&
      last?.durable &&
      last.draftRevision === expectedDraftRevision &&
      isChatComposerOwnerCurrent(state, last.owner) &&
      durableComposerScopeIdentity(snapshot.durable.scope) ===
        durableComposerScopeIdentity(last.durable.scope)
    ) {
      snapshot.durable.expectedRevision = last.durable.revision;
    }
    return snapshot;
  }

  #resolveDurableScope(state: DurableChatComposerPersistenceState) {
    const scope = resolveStoredUiConversationIdentity(state, state.sessionKey);
    if (isIncognitoComposerScope(state, scope)) {
      return null;
    }
    return resolveChatComposerDurableScope(state, scope);
  }

  #retireDurableScope(scope: DurableComposerDraftScope, revision: number) {
    const scopeKey = durableComposerScopeIdentity(scope);
    if (this.#durableRetiredScopeKey !== scopeKey) {
      this.#durableRetiredScopeKey = scopeKey;
      this.#forceDurableOwnerRestore = false;
      this.#durableRestoreProtected = false;
      void this.#durablePersistence.retire(scope, revision);
    }
  }

  #preserveCurrentDraft(state: DurableChatComposerPersistenceState) {
    this.#durableRestoreProtected = false;
    const snapshot = this.#snapshot(state, nextDraftRevision(this.#latestDraftRevision));
    this.#latestDraftRevision = snapshot.draftRevision;
    this.#persistSnapshot(state, snapshot);
  }

  #synchronizeDurablePersistence({ dictationConflict = false, stagedFiles = false } = {}) {
    const state = this.#getState();
    if (!this.#ready || !state || this.#publishing) {
      return;
    }
    const unverified = this.#observeUnverifiedOwner(state);
    const conversation = resolveStoredUiConversationIdentity(state, state.sessionKey);
    const incognito = isIncognitoComposerScope(state, conversation);
    if (!state.client?.recoveryScopeReady && (unverified || incognito)) {
      return;
    }
    const scope = resolveChatComposerDurableScope(state, conversation);
    if (!scope) {
      return;
    }
    const previous = this.#lastPersisted?.owner;
    const replaced = Boolean(
      (unverified &&
        (unverified.client !== state.client || unverified.gatewayOwner !== scope.gatewayOwner)) ||
      (previous?.recoveryScope &&
        (previous.gatewayOwner !== scope.gatewayOwner ||
          previous.recoveryScope !== scope.recoveryScope)),
    );
    if (!incognito) {
      this.#durableRetiredScopeKey = "";
    }
    if (this.#pending?.owner !== unverified) {
      this.#unverifiedOwner = null;
    }
    if (replaced) {
      releaseChatAttachmentPayloads(state.chatAttachments);
      resetChatInputHistoryNavigation(state);
      state.chatMessage = "";
      state.chatMentions = [];
      state.chatGoalDraftMode = null;
      state.chatReplyTarget = null;
      state.chatAttachments = [];
      this.#unverifiedOwner = null;
      this.#pending = null;
      this.#lastPersisted = null;
      this.#durableRestoreProtected = false;
    }
    if (incognito) {
      if (
        !this.#isUnchanged(state) ||
        (this.#lastPersisted && !isChatComposerOwnerCurrent(state, this.#lastPersisted.owner))
      ) {
        loadCapturedChatComposerState(state, conversation);
      }
      this.#retireDurableScope(scope, this.#latestDraftRevision);
      if (unverified || replaced || !previous?.recoveryScope) {
        this.#unverifiedOwner = null;
        this.#pending = null;
        this.#lastPersisted = this.#snapshot(state);
        this.#onRestored();
      }
      return;
    }
    if (replaced || (unverified && !previous?.recoveryScope && !this.#pending)) {
      this.#adoptStoredBaseline(state, true, { preserveCurrent: !replaced });
      this.#forceDurableOwnerRestore = replaced && (!unverified || this.#latestDraftRevision > 0);
      this.#onRestored();
    }
    if (this.#durableRestoreProtected) {
      this.#preserveCurrentDraft(state);
      return;
    }
    this.#durablePersistence.restore(
      scope,
      () => {
        const baseline = this.#snapshot(state);
        return {
          latestRevision: this.#forceDurableOwnerRestore ? 0 : this.#latestDraftRevision,
          dictationConflict,
          attachmentVersion: baseline.durable?.attachmentVersion,
          signature: this.#currentContentSignature(state),
          onCurrentWins: async (storedRevision, storedWriteId) => {
            if (stagedFiles) {
              this.#preserveCurrentDraft(state);
              return;
            }
            this.#forceDurableOwnerRestore = false;
            const durable = baseline.durable;
            if (!durable) {
              return;
            }
            const last = this.#lastPersisted;
            const retryLocalEdit =
              last?.draftRevision === baseline.draftRevision &&
              last.draftRevision > last.expectedDraftRevision &&
              isChatComposerOwnerCurrent(state, last.owner) &&
              this.#isUnchanged(state);
            let persisted = false;
            if (
              retryLocalEdit ||
              state.chatMessage ||
              state.chatGoalDraftMode ||
              state.chatReplyTarget ||
              (state.chatAttachments?.length ?? 0) > 0
            ) {
              persisted = await this.#durablePersistence
                .persist({
                  ...durable,
                  expectedRevision: storedRevision,
                  expectedWriteId: storedWriteId,
                })
                .catch(() => {
                  reportChatComposerDraftStorageError(state, "save");
                  return false;
                });
              if (
                this.#latestDraftRevision !== baseline.draftRevision ||
                this.#lastPersisted !== last
              ) {
                return;
              }
            }
            if (persisted) {
              this.#committedDraftRevision = baseline.draftRevision;
            } else {
              durable.revision = storedRevision;
              if (storedWriteId) {
                durable.writeId = storedWriteId;
              }
            }
            this.#lastPersisted = baseline;
          },
        };
      },
      () => ({
        scope: this.#resolveDurableScope(state),
        signature: this.#currentContentSignature(state),
        revision: this.#forceDurableOwnerRestore ? 0 : this.#latestDraftRevision,
      }),
      async (draft) => {
        if (
          stagedFiles &&
          (draft.revision !== this.#latestDraftRevision ||
            draft.attachmentVersion !== this.#lastPersisted?.durable?.attachmentVersion ||
            !sameRestoredFiles(state.chatAttachments ?? [], draft.attachments))
        ) {
          this.#preserveCurrentDraft(state);
          return;
        }
        const forceOwnerRestore =
          this.#forceDurableOwnerRestore ||
          (dictationConflict && draft.revision <= this.#latestDraftRevision);
        this.#forceDurableOwnerRestore = false;
        const displaced = state.chatAttachments ?? [];
        const newerCaption = !forceOwnerRestore && draft.revision < this.#latestDraftRevision;
        if (!newerCaption) {
          const current = chatDraftForPersistence(state);
          const text = normalizeChatComposerDraft(draft.text);
          if (
            current === state ||
            forceOwnerRestore ||
            normalizeChatComposerDraft(current.chatMessage) !== text ||
            draftMetadata(current.chatMentions) !== draftMetadata(draft.mentions)
          ) {
            resetChatInputHistoryNavigation(state);
            state.chatMessage = text;
            state.chatMentions = draft.mentions;
          }
          state.chatGoalDraftMode = draft.goalMode ?? null;
          state.chatReplyTarget = draft.replyTarget ?? null;
        }
        const goalMode = state.chatGoalDraftMode;
        if (
          goalMode?.action === "edit" &&
          draft.goalMode?.action === "edit" &&
          draft.goalMode.goalId === goalMode.goalId &&
          draft.goalAttachments.length > 0 &&
          !goalEditDrafts.has(goalMode)
        ) {
          goalEditDrafts.set(goalMode, {
            ...goalMode.previousDraft,
            chatAttachments: draft.goalAttachments,
          });
        }
        state.chatAttachments = draft.attachments;
        releaseChatAttachmentPayloads(displaced);
        const latest = Math.max(this.#latestDraftRevision, draft.revision);
        const adoptedRevision = forceOwnerRestore ? nextDraftRevision(latest) : latest;
        this.#committedDraftRevision = adoptedRevision;
        this.#latestDraftRevision = adoptedRevision;
        this.#lastPersisted = this.#snapshot(
          state,
          adoptedRevision,
          adoptedRevision,
          draft.attachmentVersion,
        );
        if (!forceOwnerRestore && !newerCaption && this.#lastPersisted.durable && draft.writeId) {
          this.#lastPersisted.durable.writeId = draft.writeId;
        }
        writeTabSnapshot(state, this.#lastPersisted, draft.attachmentVersion);
        const saving =
          (forceOwnerRestore || newerCaption) && this.#lastPersisted.durable
            ? this.#durablePersistence
                .persist({
                  ...this.#lastPersisted.durable,
                  expectedRevision: draft.revision,
                  expectedWriteId: draft.writeId,
                })
                .catch(() => reportChatComposerDraftStorageError(state, "save"))
            : undefined;
        this.#onRestored();
        await saving;
      },
    );
  }
}
