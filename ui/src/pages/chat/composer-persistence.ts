import type { DurableComposerDraftScope } from "../../lib/chat/composer-draft-store.runtime.ts";
import { updateHumanMentions } from "../../lib/chat/human-mentions.ts";
import { nextDraftRevision } from "../../lib/chat/outbox-store-draft-state.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import { resolveStoredUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import { releaseChatAttachmentPayloads } from "./attachment-payload-store.ts";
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
  type DurableChatComposerSnapshot,
  durableComposerScopeIdentity,
  loadDurableComposerStore,
  writeDurableComposerSnapshot,
} from "./durable-composer-persistence.ts";
import { chatDraftForPersistence, resetChatInputHistoryNavigation } from "./input-history.ts";

const CHAT_COMPOSER_DRAFT_PERSIST_DELAY_MS = 200;

function durableExpectation(revision: number, writeId?: string) {
  return {
    expectedRevision: revision,
    ...(revision > 0 && writeId ? { expectedWriteId: writeId } : {}),
  };
}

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
    !isIncognitoComposerScope(state, resolveStoredUiConversationIdentity(state, sessionKey)) &&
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
  #durableBaseline: { scopeIdentity: string; revision: number; writeId?: string } | null = null;
  #durableRestoreProtected = false;
  #durableOwner: ReturnType<typeof captureChatComposerOwner> | null = null;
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

  get restoring(): Promise<void> {
    return this.#durablePersistence.restoring;
  }

  get draftRevision(): number {
    return this.#latestDraftRevision;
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
        const { readDurableComposerDraft } = await loadDurableComposerStore();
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

  async #awaitRestoring() {
    let restoring: Promise<void>;
    do {
      restoring = this.restoring;
      await restoring;
    } while (restoring !== this.restoring);
  }

  #setDurableBaseline(scope: DurableComposerDraftScope, revision: number, writeId?: string) {
    this.#durableBaseline = {
      scopeIdentity: durableComposerScopeIdentity(scope),
      revision,
      writeId,
    };
  }

  #durableBaselineFor(scope: DurableComposerDraftScope) {
    return this.#durableBaseline?.scopeIdentity === durableComposerScopeIdentity(scope)
      ? this.#durableBaseline
      : null;
  }

  async #persistRestoredDraft(snapshot: DurableChatComposerSnapshot) {
    const baseline = this.#durableBaselineFor(snapshot.scope);
    if (!baseline) {
      return;
    }
    const saved = await this.#durablePersistence.persist({
      ...snapshot,
      ...durableExpectation(baseline.revision, baseline.writeId),
    });
    const active = this.durableScope;
    if (!saved || !active || this.#durableBaselineFor(active) !== baseline) {
      return;
    }
    this.#setDurableBaseline(snapshot.scope, snapshot.revision, snapshot.writeId);
    const last = this.#lastPersisted?.durable;
    if (
      last?.revision === snapshot.revision &&
      durableComposerScopeIdentity(last.scope) === baseline.scopeIdentity
    ) {
      last.writeId = snapshot.writeId;
    }
  }

  async #commitDictation(
    recordingId: string,
    prepare: (draft: string) => string | undefined,
    canApply: () => boolean,
  ): Promise<DictationDraftResult> {
    await this.#awaitRestoring();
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
    const expectation = () => {
      const baseline = this.#durableBaselineFor(durable.scope);
      return baseline
        ? durableExpectation(baseline.revision, baseline.writeId)
        : durableExpectation(durable.expectedRevision, this.#lastPersisted?.durable?.writeId);
    };
    const write = (expected: ReturnType<typeof durableExpectation>) =>
      writeDurableComposerSnapshot({
        ...durable,
        ...expected,
        consumeDictation: { recordingId, isCurrent: current },
      });
    const expected = expectation();
    let outcome = await write(expected);
    for (let attempt = 0; outcome.result.status === "conflict"; attempt++) {
      if (!current()) {
        return undefined;
      }
      this.#durablePersistence.resetRestoreScope();
      this.#synchronizeDurablePersistence();
      await this.#awaitRestoring();
      const reconciled = expectation();
      if (
        attempt !== 0 ||
        !current() ||
        reconciled.expectedRevision >= snapshot.draftRevision ||
        (reconciled.expectedRevision === expected.expectedRevision &&
          reconciled.expectedWriteId === expected.expectedWriteId)
      ) {
        return undefined;
      }
      outcome = await write(reconciled);
    }
    const { result, payloadUnavailable } = outcome;
    if (result.status === "dictation-missing") {
      return "handled";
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
    this.#setDurableBaseline(durable.scope, snapshot.draftRevision, durable.writeId);
    resetChatInputHistoryNavigation(state);
    state.chatMessage = snapshot.chatMessage;
    state.chatMentions = snapshot.mentions;
    this.#latestDraftRevision = this.#committedDraftRevision = snapshot.draftRevision;
    this.#lastPersisted = snapshot;
    writeTabSnapshot(state, snapshot, durable.attachmentVersion);
    this.#onRestored();
    return "saved";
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
    this.#durableBaseline = null;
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
    this.#durableBaseline = null;
    const { revisions, snapshot: stored } = loadChatComposerState(state, state.sessionKey);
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
  ): ChatComposerPersistResult {
    this.#pending = snapshot;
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
        const durable = snapshot.durable;
        const baseline = this.#durableBaselineFor(durable.scope);
        const writeSnapshot =
          baseline && baseline.revision < durable.expectedRevision
            ? { ...durable, ...durableExpectation(baseline.revision, baseline.writeId) }
            : durable;
        this.#setDurableBaseline(durable.scope, durable.revision, durable.writeId);
        void this.#durablePersistence.persist(writeSnapshot);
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
    return captureChatComposerDraftSnapshot(
      state,
      this.#resolveDurableScope(state),
      draftRevision,
      expectedDraftRevision,
      this.#lastPersisted,
      restoredAttachmentVersion,
    );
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
      this.#durableBaseline = null;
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
    if (
      isIncognitoComposerScope(state, resolveStoredUiConversationIdentity(state, state.sessionKey))
    ) {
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
          onCurrentWins: async (storedRevision, storedWriteId) => {
            this.#setDurableBaseline(scope, storedRevision, storedWriteId);
            this.#forceDurableOwnerRestore = false;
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
              await this.#persistRestoredDraft(baseline.durable);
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
        this.#setDurableBaseline(scope, draft.revision, draft.writeId);
        const forceOwnerRestore = this.#forceDurableOwnerRestore;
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
            ? this.#persistRestoredDraft(this.#lastPersisted.durable)
            : undefined;
        this.#onRestored();
        return saving;
      },
    );
  }
}
