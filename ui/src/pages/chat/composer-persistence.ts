import type { DurableComposerDraftScope } from "../../lib/chat/composer-draft-store.runtime.ts";
import { mergeDraftDictationReceipts } from "../../lib/chat/draft-dictation-receipts.ts";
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
} from "./composer-draft-storage.ts";
import { chatAttachmentDraftSignature, normalizeChatComposerDraft } from "./composer-draft.ts";
import { reportChatComposerDraftStorageError } from "./composer-persistence-feedback.ts";
import { captureChatComposerDraftSnapshot } from "./composer-persistence-snapshot.ts";
import {
  type captureChatComposerOwner,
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
} from "./durable-composer-persistence.ts";
import { chatDraftForPersistence, resetChatInputHistoryNavigation } from "./input-history.ts";

const CHAT_COMPOSER_DRAFT_PERSIST_DELAY_MS = 200;

function sameMentions(a: ChatComposerPersistenceState["chatMentions"], b: typeof a) {
  return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
}

function matchesStoredMetadata(
  stored: StoredChatComposerSnapshot | null,
  mentions: ChatComposerPersistenceState["chatMentions"],
  goalMode: ChatComposerPersistenceState["chatGoalDraftMode"],
  replyTarget: ChatComposerPersistenceState["chatReplyTarget"],
) {
  return (
    sameMentions(stored?.mentions, mentions) &&
    JSON.stringify(stored?.goalMode ?? null) === JSON.stringify(goalMode ?? null) &&
    JSON.stringify(stored?.replyTarget ?? null) === JSON.stringify(replyTarget ?? null)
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
    dictationRecordingIds: snapshot.durable?.dictationRecordingIds,
    expectedDraftRevision,
  });
}

function restoreChatComposerState(
  state: ChatComposerPersistenceState,
  options: RestoreOptions = {},
): boolean {
  state.chatMessage = normalizeChatComposerDraft(state.chatMessage);
  const sessionKey = options.sessionKey ?? state.sessionKey;
  const snapshot = loadChatComposerState(state, sessionKey).snapshot;
  if (!snapshot) {
    return false;
  }
  if (
    !isIncognitoComposerScope(state, resolveUiConversationIdentity(state, sessionKey)) &&
    (!options.preserveCurrent ||
      (!state.chatMessage && !state.chatGoalDraftMode && !state.chatReplyTarget))
  ) {
    resetChatInputHistoryNavigation(state);
    state.chatMessage = snapshot.draft;
    state.chatMentions = snapshot.mentions;
    state.chatGoalDraftMode = snapshot.goalMode ?? null;
    state.chatReplyTarget = snapshot.replyTarget ?? null;
  }
  if ((!options.preserveCurrent && snapshot.queue.length > 0) || state.chatQueue.length === 0) {
    replaceChatOutboxQueue(state, snapshot.queue);
  }
  return true;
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
  // A transient disconnect invalidates scope readiness, not the owner authenticated
  // by this client. Client or Gateway replacement still fences the cached owner.
  #durableOwner: ReturnType<typeof captureChatComposerOwner> | null = null;
  #durableRetiredScopeKey = "";
  #forceDurableOwnerRestore = false;
  #dictationReceipts?: { scope: string; ids?: readonly string[] };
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

  get restoring(): Promise<void> {
    return this.#durablePersistence.restoring;
  }

  get draftRevision(): number {
    return this.#latestDraftRevision;
  }

  async restoreDictationDraft(
    recordings: readonly { recordingId: string; text: string }[],
    canRestore: () => boolean,
    update: (text: string, mentions: ChatComposerPersistenceState["chatMentions"]) => void,
    insert: boolean,
  ) {
    const state = this.#getState();
    const scope = this.durableScope;
    if (!state || !scope) {
      return undefined;
    }
    await this.restoring;
    const { readDurableComposerDraft } =
      await import("../../lib/chat/composer-draft-store.runtime.ts");
    const result = await readDurableComposerDraft(scope);
    if (!canRestore()) {
      return undefined;
    }
    if (result.status === "storage-failed") {
      reportChatComposerDraftStorageError(state, "restore");
    }
    const stored = result.status === "found" ? result.draft : result;
    const saved = "dictationRecordingIds" in stored ? (stored.dictationRecordingIds ?? []) : [];
    const live =
      this.#dictationReceipts?.scope === durableComposerScopeIdentity(scope)
        ? this.#dictationReceipts.ids
        : undefined;
    const unsaved = recordings.filter(({ recordingId }) => !saved.includes(recordingId));
    const text = unsaved
      .filter(({ recordingId }) => !live?.includes(recordingId))
      .map((recording) => recording.text)
      .join("\n\n");
    const draft = chatDraftForPersistence(state);
    const hasDraft = Boolean(normalizeChatComposerDraft(draft.chatMessage));
    if (text && !insert && hasDraft) {
      return { status: "needs-insert" as const };
    }
    const persisted =
      unsaved.length === 0 ||
      (await this.saveDictationDraft(
        unsaved.map(({ recordingId }) => recordingId),
        () => {
          if (text) {
            update(hasDraft ? draft.chatMessage + "\n\n" + text : text, draft.chatMentions);
          }
        },
        result.status === "found"
          ? result.draft.revision
          : result.status === "not-found"
            ? (result.revision ?? 0)
            : undefined,
      ));
    const acknowledge = recordings
      .filter(({ recordingId }) => persisted || saved.includes(recordingId))
      .map(({ recordingId }) => recordingId);
    return { status: "handled" as const, acknowledge, restored: text.length > 0 };
  }

  saveDictationDraft(
    recordingIds: readonly string[],
    update: () => void,
    durableBaseline?: number,
  ): Promise<boolean> {
    const state = this.#getState();
    const scope = state && this.#resolveDurableScope(state);
    if (!this.#ready || !state || !scope || this.#publishing) {
      update();
      return Promise.resolve(false);
    }
    const identity = durableComposerScopeIdentity(scope);
    const previous = this.#dictationReceipts;
    this.#dictationReceipts = {
      scope: identity,
      ids: mergeDraftDictationReceipts(
        previous?.scope === identity ? previous.ids : undefined,
        recordingIds,
      ),
    };
    update();
    const snapshot = this.#snapshot(
      state,
      this.#pending?.draftRevision ?? nextDraftRevision(this.#latestDraftRevision),
    );
    if (snapshot.durable && durableBaseline !== undefined) {
      snapshot.durable.expectedRevision = durableBaseline;
    }
    this.#latestDraftRevision = Math.max(this.#latestDraftRevision, snapshot.draftRevision);
    this.#clearTimer();
    let receipt: Promise<boolean> | undefined;
    this.#persistSnapshot(state, snapshot, false, (write) => (receipt = write));
    return receipt ?? Promise.resolve(false);
  }

  start() {
    const state = this.#getState();
    if (!state) {
      return;
    }
    this.#ready = true;
    this.#pending = null;
    const stored = this.#adoptStoredBaseline(state);
    const draft = chatDraftForPersistence(state);
    this.#durableRestoreProtected =
      (state.chatAttachments?.length ?? 0) > 0 ||
      (stored?.draft ?? "") !== draft.chatMessage ||
      !matchesStoredMetadata(
        stored,
        draft.chatMentions,
        state.chatGoalDraftMode,
        state.chatReplyTarget,
      );
    this.#synchronizeDurablePersistence();
  }

  stop() {
    this.persistNow();
    this.#ready = false;
    this.#durablePersistence.resetRestoreScope();
    this.#pending = null;
    this.#clearTimer();
  }

  restore(options: RestoreOptions = {}): boolean {
    const state = this.#getState();
    if (!state) {
      return false;
    }
    const restored = restoreChatComposerState(state, options);
    this.#pending = null;
    this.#clearTimer();
    this.#adoptStoredBaseline(state);
    this.#durableRestoreProtected = false;
    this.#onRestored();
    return restored;
  }

  #adoptStoredBaseline(state: DurableChatComposerPersistenceState, useLatestAttempt = false) {
    const {
      revisions,
      snapshot: stored,
      dictationRecordingIds,
    } = loadChatComposerState(state, state.sessionKey);
    const durableScope = dictationRecordingIds?.length ? this.#resolveDurableScope(state) : null;
    if (
      durableScope &&
      normalizeChatComposerDraft(chatDraftForPersistence(state).chatMessage) ===
        (stored?.draft ?? "")
    ) {
      const scope = durableComposerScopeIdentity(durableScope);
      this.#dictationReceipts = {
        scope,
        ids: mergeDraftDictationReceipts(
          this.#dictationReceipts?.scope === scope ? this.#dictationReceipts.ids : undefined,
          dictationRecordingIds,
        ),
      };
    }
    this.#committedDraftRevision = revisions.committed;
    this.#latestDraftRevision = revisions.latestAttempt;
    const revision = useLatestAttempt ? revisions.latestAttempt : revisions.committed;
    this.#lastPersisted = this.#snapshot(state, revision, revision, stored?.attachmentVersion);
    this.#durablePersistence.resetRestoreScope();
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
      const baseline = Math.max(this.#latestDraftRevision, this.#pending?.draftRevision ?? 0);
      const draftRevision = nextDraftRevision(baseline);
      this.#latestDraftRevision = draftRevision;
      this.#pending = this.#snapshot(state, draftRevision);
      // An edit owns the draft before its debounced write. Otherwise another
      // pane's older async action can publish over it and fence out that write.
      markChatComposerEdit(state, draftRevision);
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
      snapshot = this.#snapshot(state, nextDraftRevision(this.#latestDraftRevision));
      this.#latestDraftRevision = snapshot.draftRevision;
    }
    this.#clearTimer();
    this.#persistSnapshot(state, snapshot);
  }

  persistChangedState() {
    // Settle the old account’s already-captured durable input before replacing
    // presentation; never mint a new write from it under the incoming account.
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
      resolveUiConversationIdentity(state, state.sessionKey)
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
      if (
        !baseline.chatMessage &&
        !baseline.goalMode &&
        !baseline.replyTarget &&
        baseline.attachments.length === 0
      ) {
        this.#pending = null;
        this.#clearTimer();
        return { status: "persisted" };
      }
      const { revisions, snapshot: stored } = loadCapturedChatComposerState(state, baseline.scope);
      const storedRevision = revisions.committed;
      if (
        baseline.attachments.length === 0 &&
        storedRevision === baseline.draftRevision &&
        stored?.draft === baseline.chatMessage &&
        matchesStoredMetadata(stored, baseline.mentions, baseline.goalMode, baseline.replyTarget)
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
    snapshot ??= this.#snapshot(state, nextDraftRevision(this.#latestDraftRevision));
    this.#latestDraftRevision = Math.max(this.#latestDraftRevision, snapshot.draftRevision);
    this.#clearTimer();
    return this.#persistSnapshot(state, snapshot, enforceExpectedRevision);
  }

  #persistSnapshot(
    state: DurableChatComposerPersistenceState,
    snapshot: ChatComposerDraftSnapshot,
    enforceExpectedRevision = false,
    onDurableWrite?: (write: Promise<boolean>) => void,
  ): ChatComposerPersistResult {
    // Presence notifications synchronously reenter the controller. Publish this
    // exact snapshot first; subscribers must not mint a second write for it.
    this.#pending = snapshot;
    this.#publishing = true;
    let status: ChatComposerPersistStatus;
    try {
      // A pending snapshot may outlive its authenticated owner. Settle its
      // durable write without publishing into another owner's tab metadata.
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
        const write = this.#durablePersistence.persist(snapshot.durable);
        onDurableWrite?.(write);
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

  #isUnchanged(state: ChatComposerPersistenceState): boolean {
    const last = this.#lastPersisted;
    // Authentication unlocks durable restoration; it does not edit the draft.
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
    if (
      snapshot.durable &&
      this.#dictationReceipts?.scope === durableComposerScopeIdentity(snapshot.durable.scope)
    ) {
      snapshot.durable.dictationRecordingIds = this.#dictationReceipts.ids;
    }
    return snapshot;
  }

  #resolveDurableScope(state: DurableChatComposerPersistenceState) {
    const scope = resolveUiConversationIdentity(state, state.sessionKey);
    if (isIncognitoComposerScope(state, scope)) {
      return null;
    }
    return resolveChatComposerDurableScope(state, scope);
  }

  #retireDurableScope(scope: DurableComposerDraftScope, revision: number) {
    const scopeKey = durableComposerScopeIdentity(scope);
    if (this.#durableRetiredScopeKey !== scopeKey) {
      this.#durableRetiredScopeKey = scopeKey;
      this.#durableOwner = null;
      this.#forceDurableOwnerRestore = false;
      this.#durableRestoreProtected = false;
      void this.#durablePersistence.retire(scope, revision);
    }
  }

  #synchronizeDurablePersistence() {
    const state = this.#getState();
    if (!this.#ready || !state || this.#publishing) {
      return;
    }
    const scope = resolveChatComposerDurableScope(state);
    if (isIncognitoComposerScope(state, resolveUiConversationIdentity(state, state.sessionKey))) {
      if (scope) {
        if (
          !this.#isUnchanged(state) ||
          (this.#lastPersisted && !isChatComposerOwnerCurrent(state, this.#lastPersisted.owner))
        ) {
          loadChatComposerState(state, state.sessionKey);
        }
        this.#retireDurableScope(scope, this.#latestDraftRevision);
      }
      return;
    }
    this.#durableRetiredScopeKey = "";
    if (!scope) {
      return;
    }
    const previousOwner = this.#durableOwner;
    // Draft writes notify panes synchronously. Publish the new owner before
    // clearing the old draft so reentrant persistence cannot repeat this transition.
    this.#durableOwner = {
      client: state.client,
      gatewayOwner: scope.gatewayOwner,
      recoveryScope: scope.recoveryScope,
    };
    if (
      previousOwner &&
      (previousOwner.gatewayOwner !== scope.gatewayOwner ||
        previousOwner.recoveryScope !== scope.recoveryScope)
    ) {
      releaseChatAttachmentPayloads(state.chatAttachments);
      resetChatInputHistoryNavigation(state);
      state.chatMessage = "";
      state.chatMentions = [];
      state.chatGoalDraftMode = null;
      state.chatReplyTarget = null;
      state.chatAttachments = [];
      this.#pending = null;
      // Read the replacement account; never clear its saved draft with old presentation.
      restoreChatComposerState(state);
      this.#lastPersisted = null;
      this.#adoptStoredBaseline(state, true);
      this.#durableRestoreProtected = false;
      this.#forceDurableOwnerRestore = true;
      this.#onRestored();
    }
    if (this.#durableRestoreProtected) {
      this.#durableRestoreProtected = false;
      const snapshot = this.#snapshot(state, nextDraftRevision(this.#latestDraftRevision));
      this.#latestDraftRevision = snapshot.draftRevision;
      this.#persistSnapshot(state, snapshot);
      return;
    }
    this.#durablePersistence.restore(
      scope,
      () => {
        const baseline = this.#snapshot(state);
        return {
          latestRevision: this.#forceDurableOwnerRestore ? 0 : this.#latestDraftRevision,
          attachmentVersion: baseline.durable?.attachmentVersion,
          signature: this.#currentContentSignature(state),
          onCurrentWins: (storedRevision) => {
            this.#forceDurableOwnerRestore = false;
            // A local write has a newer revision than the one it replaced.
            // An empty snapshot adopted on startup or restore has no edit to retry.
            const last = this.#lastPersisted;
            const retryLocalEdit =
              last?.draftRevision === baseline.draftRevision &&
              last.draftRevision > last.expectedDraftRevision &&
              isChatComposerOwnerCurrent(state, last.owner) &&
              this.#isUnchanged(state);
            if (
              baseline.durable &&
              (retryLocalEdit ||
                state.chatMessage ||
                state.chatGoalDraftMode ||
                state.chatReplyTarget ||
                (state.chatAttachments?.length ?? 0) > 0)
            ) {
              void this.#durablePersistence.persist({
                ...baseline.durable,
                expectedRevision: storedRevision,
              });
            }
          },
        };
      },
      () => ({
        scope: this.#resolveDurableScope(state),
        signature: this.#currentContentSignature(state),
        revision: this.#forceDurableOwnerRestore ? 0 : this.#latestDraftRevision,
      }),
      (draft) => {
        const forceOwnerRestore = this.#forceDurableOwnerRestore;
        this.#forceDurableOwnerRestore = false;
        const displaced = state.chatAttachments ?? [];
        const newerCaption = !forceOwnerRestore && draft.revision < this.#latestDraftRevision;
        if (!newerCaption) {
          const current = chatDraftForPersistence(state);
          const text = normalizeChatComposerDraft(draft.text);
          // Rehydrating the same saved input must not end live prompt navigation.
          if (
            current === state ||
            forceOwnerRestore ||
            normalizeChatComposerDraft(current.chatMessage) !== text ||
            !sameMentions(current.chatMentions, draft.mentions)
          ) {
            resetChatInputHistoryNavigation(state);
            state.chatMessage = text;
            state.chatMentions = draft.mentions;
          }
          state.chatGoalDraftMode = draft.goalMode ?? null;
          state.chatReplyTarget = draft.replyTarget ?? null;
        }
        state.chatAttachments = draft.attachments;
        releaseChatAttachmentPayloads(displaced);
        const latest = Math.max(this.#latestDraftRevision, draft.revision);
        const adoptedRevision = forceOwnerRestore ? nextDraftRevision(latest) : latest;
        // Storage presence notifications synchronously invalidate every pane. Adopt
        // the complete restored draft before they can schedule another write.
        this.#committedDraftRevision = adoptedRevision;
        this.#latestDraftRevision = adoptedRevision;
        this.#lastPersisted = this.#snapshot(
          state,
          adoptedRevision,
          adoptedRevision,
          draft.attachmentVersion,
        );
        writeTabSnapshot(state, this.#lastPersisted, draft.attachmentVersion);
        if ((forceOwnerRestore || newerCaption) && this.#lastPersisted.durable) {
          void this.#durablePersistence.persist({
            ...this.#lastPersisted.durable,
            expectedRevision: draft.revision,
          });
        }
        this.#onRestored();
      },
    );
  }
}
