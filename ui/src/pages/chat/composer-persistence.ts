import type { ChatAttachment, ComposerAttachmentManifest } from "../../lib/chat/chat-types.ts";
import { composerAttachmentIds } from "../../lib/chat/composer-attachment-manifest.ts";
import type { DurableComposerDraftScope } from "../../lib/chat/composer-draft-store.runtime.ts";
import { updateHumanMentions } from "../../lib/chat/human-mentions.ts";
import { nextDraftRevision } from "../../lib/chat/outbox-store-draft-state.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import { resolveUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import {
  chatAttachmentDraftId,
  generateAttachmentId,
  getChatAttachmentDataUrl,
  rememberChatAttachmentDraftPayload,
  checkpointChatAttachments,
  releaseDisplacedChatAttachmentPayloads,
  releaseChatAttachmentPayloads,
} from "./attachment-payload-store.ts";
import { goalEditAttachmentReads } from "./chat-goal-attachment-checkpoint.ts";
import { replaceChatOutboxQueue } from "./chat-outbox-queue.ts";
import type { ChatAttachmentRecoveryPolicy } from "./chat-send-contract.ts";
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
  type RestoredComposerInput,
  writeDurableComposerSnapshot,
} from "./durable-composer-persistence.ts";
import { chatDraftForPersistence, resetChatInputHistoryNavigation } from "./input-history.ts";

const CHAT_COMPOSER_DRAFT_PERSIST_DELAY_MS = 200;
const NO_UNHYDRATED_ATTACHMENTS: ComposerAttachmentManifest = { visible: [] };

type UnresolvedComposerAttachments = {
  scope: string;
  manifest?: ComposerAttachmentManifest;
  version?: string;
  restored?: boolean;
  attachments?: ReadonlyMap<string, ChatAttachment>;
  retire?: (attachment: ChatAttachment) => boolean;
};
type ComposerAttachmentMembership =
  | UnresolvedComposerAttachments
  | { scope: string; manifest: null };

export type ComposerAttachmentCustody = {
  membership: ComposerAttachmentMembership;
  draftRevision: number;
};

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
    attachmentManifest: snapshot.durable?.attachmentManifest,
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
  #editableInput = { signature: "", generation: 0 };
  #attachmentMembership?: ComposerAttachmentMembership;
  #durableOwner: ReturnType<typeof captureChatComposerOwner> | null = null;
  #durableRetiredScopeKey = "";
  #forceDurableOwnerRestore = false;
  readonly #durablePersistence = new DurableChatComposerPersistence(
    (operation) => {
      const state = this.#getState();
      if (!state) {
        return;
      }
      const scope = operation === "restore" && this.#resolveDurableScope(state);
      if (scope) {
        this.#retainUnresolved(scope);
      }
      reportChatComposerDraftStorageError(state, operation);
    },
    () => this.persistChangedState(),
  );

  readonly #getState: () => DurableChatComposerPersistenceState | undefined;
  readonly #onRestored: (ownerChanged?: boolean) => void;

  constructor(
    getState: () => DurableChatComposerPersistenceState | undefined,
    onRestored: (ownerChanged?: boolean) => void = () => {},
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

  get restoring() {
    return this.#durablePersistence.restoring;
  }

  waitForSubmissionAttachments(
    policy?: ChatAttachmentRecoveryPolicy,
    consumes?: (attachment: ChatAttachment) => boolean,
  ): Promise<boolean> | undefined {
    const state = this.#getState();
    const scope = state && this.#resolveDurableScope(state);
    const pending = scope && this.#unresolvedFor(scope);
    if (!state || !scope || !pending) {
      return undefined;
    }
    if (consumes) {
      const missing = this.unresolvedAttachments(state.chatAttachments ?? []);
      if (missing && !missing.some(consumes)) {
        return undefined;
      }
    }
    if (
      (policy === "known" && this.#canUseLiveAttachments(pending)) ||
      ((policy === "live" || policy === "copy") &&
        this.#durablePersistence.metadataUnavailable(scope) &&
        this.#canUseLiveAttachments(pending, true))
    ) {
      return undefined;
    }
    if (pending.manifest) {
      const live = new Set(
        state.chatAttachments?.filter(getChatAttachmentDataUrl).map(chatAttachmentDraftId),
      );
      const goal = state.chatGoalDraftMode;
      const originalsAvailable =
        policy !== "copy" ||
        goal?.action !== "edit" ||
        (pending.manifest.original ?? pending.manifest.visible).every((id) =>
          goal.previousDraft.chatAttachments?.some(
            (attachment) =>
              chatAttachmentDraftId(attachment) === id && getChatAttachmentDataUrl(attachment),
          ),
        );
      if (originalsAvailable && pending.manifest.visible.every((id) => live.has(id))) {
        return undefined;
      }
    }
    const client = state.client;
    const revision = this.#latestDraftRevision;
    this.#synchronizeDurablePersistence();
    const restoring = this.restoring;
    return restoring.then((outcome) => {
      const active = this.durableScope;
      const unresolved = this.#unresolvedFor(active);
      return (
        this.#ready &&
        this.#getState() === state &&
        state.client === client &&
        active !== null &&
        durableComposerScopeIdentity(active) === durableComposerScopeIdentity(scope) &&
        this.restoring === restoring &&
        this.#latestDraftRevision === revision &&
        (!unresolved ||
          (outcome === "unavailable" &&
            (policy === "live" || policy === "copy") &&
            this.#canUseLiveAttachments(unresolved, true)))
      );
    });
  }

  #canUseLiveAttachments(pending: UnresolvedComposerAttachments, unavailable = false): boolean {
    const goal = this.#getState()?.chatGoalDraftMode;
    return (
      pending.manifest === undefined &&
      pending.version === undefined &&
      !pending.restored &&
      (!goal || (unavailable && (goal.action !== "edit" || goalEditAttachmentReads.has(goal))))
    );
  }

  unresolvedAttachments(ready: readonly ChatAttachment[]): readonly ChatAttachment[] | undefined {
    const scope = this.durableScope;
    const pending = this.#unresolvedFor(scope);
    if (!scope || !pending) {
      return [];
    }
    if (!pending.manifest) {
      return this.#durablePersistence.metadataUnavailable(scope) &&
        this.#canUseLiveAttachments(pending, true)
        ? []
        : undefined;
    }
    const live = new Set(ready.filter(getChatAttachmentDataUrl).map(chatAttachmentDraftId));
    const missing: ChatAttachment[] = [];
    for (const id of composerAttachmentIds(pending.manifest)) {
      if (!live.has(id)) {
        const attachment = pending.attachments?.get(id);
        if (!attachment) {
          return undefined;
        }
        missing.push(attachment);
      }
    }
    return missing;
  }

  waitForAttachmentMetadata(): Promise<boolean> | undefined {
    const state = this.#getState();
    const scope = this.durableScope;
    if (!state || !scope || !this.#ready) {
      return undefined;
    }
    const identity = durableComposerScopeIdentity(scope);
    this.#synchronizeDurablePersistence();
    return this.#durablePersistence.waitForMetadata(scope)?.then((settled) => {
      const active = this.durableScope;
      const pending = this.#unresolvedFor(active);
      return (
        (settled === true ||
          (settled === "unavailable" &&
            pending !== undefined &&
            this.#canUseLiveAttachments(pending, true))) &&
        this.#ready &&
        this.#getState() === state &&
        active !== null &&
        durableComposerScopeIdentity(active) === identity
      );
    });
  }

  removeUnresolvedAttachments(removed: readonly ChatAttachment[]) {
    const pending = this.#unresolvedFor(this.durableScope);
    if (!pending?.manifest || removed.length === 0) {
      return;
    }
    const ids = new Set(removed.map(chatAttachmentDraftId));
    pending.manifest = {
      ...pending.manifest,
      visible: pending.manifest.visible.filter((id) => !ids.has(id)),
    };
  }

  retireUnresolvedAttachments(retire: (attachment: ChatAttachment) => boolean) {
    const scope = this.durableScope;
    if (scope && this.#hasUnresolved(scope)) {
      this.#retainUnresolved(scope).retire = retire;
    }
  }

  setUnresolvedGoalAttachmentVisibility(editing: boolean) {
    const pending = this.#unresolvedFor(this.durableScope);
    const manifest = pending?.manifest;
    if (pending && manifest) {
      pending.manifest = editing
        ? { ...manifest, original: manifest.visible }
        : { visible: [...new Set([...(manifest.original ?? []), ...manifest.visible])] };
    }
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
    snapshot.contentSignature = this.#currentContentSignature(
      state,
      snapshot.chatMessage,
      snapshot.mentions,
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
        this.#synchronizeDurablePersistence();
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

  captureAttachmentCustody(): ComposerAttachmentCustody | undefined {
    const scope = this.durableScope;
    const membership = this.#attachmentMembership;
    return scope && membership?.scope === durableComposerScopeIdentity(scope)
      ? { membership: { ...membership }, draftRevision: this.#latestDraftRevision }
      : undefined;
  }

  start(custody?: ComposerAttachmentCustody) {
    const state = this.#getState();
    if (!state) {
      return;
    }
    this.#ready = true;
    this.#pending = null;
    const scope = this.#resolveDurableScope(state);
    const transferred =
      scope && custody?.membership.scope === durableComposerScopeIdentity(scope)
        ? custody
        : undefined;
    const stored = this.#adoptStoredBaseline(state, false, transferred?.membership);
    const draft = chatDraftForPersistence(state);
    if (transferred) {
      this.#latestDraftRevision = Math.max(this.#latestDraftRevision, transferred.draftRevision);
    } else if (
      (state.chatAttachments?.length ?? 0) > 0 ||
      (stored?.draft ?? "") !== draft.chatMessage ||
      !matchesStoredMetadata(
        stored,
        draft.chatMentions,
        state.chatGoalDraftMode,
        state.chatReplyTarget,
      )
    ) {
      this.#latestDraftRevision = nextDraftRevision(this.#latestDraftRevision);
    }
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
    this.#onRestored();
    return restored;
  }

  #adoptStoredBaseline(
    state: DurableChatComposerPersistenceState,
    useLatestAttempt = false,
    transferred?: ComposerAttachmentMembership,
  ) {
    const { revisions, snapshot: stored } = loadChatComposerState(state, state.sessionKey);
    this.#committedDraftRevision = revisions.committed;
    this.#latestDraftRevision = revisions.latestAttempt;
    const revision = useLatestAttempt ? revisions.latestAttempt : revisions.committed;
    const scope = this.#resolveDurableScope(state);
    this.#attachmentMembership =
      transferred ??
      (scope
        ? {
            scope: durableComposerScopeIdentity(scope),
            manifest: stored?.attachmentManifest,
            version: stored?.attachmentVersion,
            restored: Boolean(
              stored &&
              (stored.draft ||
                stored.mentions?.length ||
                stored.goalMode ||
                stored.replyTarget ||
                stored.attachmentManifest !== undefined ||
                stored.attachmentVersion !== undefined ||
                revisions.committed > 0),
            ),
          }
        : undefined);
    this.#lastPersisted = this.#snapshot(state, revision, revision);
    this.#durablePersistence.resetRestoreScope();
    return stored;
  }

  schedule(change?: "replace") {
    const state = this.#getState();
    if (!this.#ready || !state) {
      return;
    }
    this.#observeEditableInput(state);
    const scope =
      (change === "replace" ||
        (this.#attachmentMembership && this.#attachmentMembership.manifest !== null)) &&
      this.#resolveDurableScope(state);
    const supersedesAttachments = change === "replace" && scope && this.#hasUnresolved(scope);
    if (supersedesAttachments) {
      this.#retainUnresolved(scope).manifest = NO_UNHYDRATED_ATTACHMENTS;
      this.#durablePersistence.resetRestoreScope();
    }
    const unchanged = !supersedesAttachments && this.#isUnchanged(state);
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
    if (scope && this.#unresolvedFor(scope)) {
      this.#synchronizeDurablePersistence();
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
        void this.#persistDurable(snapshot.durable);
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

  #persistDurable(snapshot: DurableChatComposerSnapshot) {
    const unresolved = this.#unresolvedFor(snapshot.scope);
    if (!unresolved) {
      return this.#durablePersistence.persist(snapshot);
    }
    if (snapshot.attachmentManifest) {
      const fence = this.#durablePersistence.pendingRestoreFence(snapshot.scope);
      if (fence && snapshot.revision > fence.expectedRevision) {
        return this.#durablePersistence.persist({ ...snapshot, ...fence });
      }
    }
    if (
      unresolved.attachments &&
      snapshot.attachmentManifest &&
      !this.#durablePersistence.isRestoring(snapshot.scope)
    ) {
      return this.#durablePersistence.persist(snapshot);
    }
    const manifest = unresolved.manifest;
    if (
      (!manifest && unresolved.version === undefined) ||
      (manifest && !composerAttachmentIds(manifest).length && snapshot.attachmentManifest)
    ) {
      return this.#durablePersistence.persistBeforeMetadata(snapshot);
    }
    return undefined;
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
      snapshot.contentSignature ===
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

  #observeEditableInput(state: ChatComposerPersistenceState): number {
    const input = chatDraftForPersistence(state);
    const signature = JSON.stringify([
      input.chatMessage,
      draftMetadata(input.chatMentions, state.chatGoalDraftMode, state.chatReplyTarget),
    ]);
    if (signature !== this.#editableInput.signature) {
      this.#editableInput = { signature, generation: this.#editableInput.generation + 1 };
    }
    return this.#editableInput.generation;
  }

  #restoreEditableInput(
    state: ChatComposerPersistenceState,
    input: RestoredComposerInput,
    force: boolean,
  ) {
    const current = chatDraftForPersistence(state);
    const text = normalizeChatComposerDraft(input.text);
    if (
      current === state ||
      force ||
      normalizeChatComposerDraft(current.chatMessage) !== text ||
      draftMetadata(current.chatMentions) !== draftMetadata(input.mentions)
    ) {
      resetChatInputHistoryNavigation(state);
      state.chatMessage = text;
      state.chatMentions = input.mentions;
    }
    const goal = state.chatGoalDraftMode;
    if (
      force ||
      goal?.action !== "edit" ||
      input.goalMode?.action !== "edit" ||
      goal.goalId !== input.goalMode.goalId ||
      goal.sessionId !== input.goalMode.sessionId ||
      draftMetadata(undefined, goal) !== draftMetadata(undefined, input.goalMode)
    ) {
      state.chatGoalDraftMode = input.goalMode ?? null;
    }
    state.chatReplyTarget = input.replyTarget ?? null;
  }

  #snapshot(
    state: DurableChatComposerPersistenceState,
    draftRevision: number = this.#latestDraftRevision,
    expectedDraftRevision: number = this.#committedDraftRevision,
    restoredAttachmentVersion?: string,
  ): ChatComposerDraftSnapshot {
    const scope = this.#resolveDurableScope(state);
    return captureChatComposerDraftSnapshot(
      state,
      scope,
      draftRevision,
      expectedDraftRevision,
      this.#lastPersisted,
      restoredAttachmentVersion,
      this.#unresolvedFor(scope),
    );
  }

  #unresolvedFor(scope: DurableComposerDraftScope | null) {
    const pending = this.#attachmentMembership;
    return scope &&
      pending?.manifest !== null &&
      pending?.scope === durableComposerScopeIdentity(scope)
      ? pending
      : undefined;
  }

  #attachmentsAreLive(scope: DurableComposerDraftScope): boolean {
    return (
      this.#attachmentMembership?.manifest === null &&
      this.#attachmentMembership.scope === durableComposerScopeIdentity(scope)
    );
  }

  #settleAttachments(scope: DurableComposerDraftScope) {
    this.#attachmentMembership = { scope: durableComposerScopeIdentity(scope), manifest: null };
  }

  #hasUnresolved(scope: DurableComposerDraftScope): boolean {
    return this.#unresolvedFor(scope) !== undefined || this.#durablePersistence.isRestoring(scope);
  }

  #retainUnresolved(scope: DurableComposerDraftScope): UnresolvedComposerAttachments {
    return (this.#attachmentMembership = this.#unresolvedFor(scope) ?? {
      scope: durableComposerScopeIdentity(scope),
      manifest: this.#attachmentsAreLive(scope) ? NO_UNHYDRATED_ATTACHMENTS : undefined,
    });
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
      if (this.#attachmentMembership?.scope === scopeKey) {
        this.#attachmentMembership = undefined;
      }
      this.#durableOwner = null;
      this.#forceDurableOwnerRestore = false;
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
      this.#forceDurableOwnerRestore = true;
      this.#onRestored(true);
    }
    let initialMembership: UnresolvedComposerAttachments | undefined;
    const tabRevision = this.#committedDraftRevision;
    this.#durablePersistence.restore(
      scope,
      () => {
        if (!this.#attachmentsAreLive(scope)) {
          this.#retainUnresolved(scope);
        }
        const baseline = this.#snapshot(state);
        const unresolved = this.#unresolvedFor(scope);
        initialMembership = unresolved && { ...unresolved };
        return {
          latestRevision: this.#forceDurableOwnerRestore ? 0 : this.#latestDraftRevision,
          tabRevision: baseline.expectedDraftRevision,
          attachmentVersion: baseline.durable?.attachmentVersion,
          attachmentManifest:
            unresolved?.manifest ??
            (this.#attachmentsAreLive(scope) ? NO_UNHYDRATED_ATTACHMENTS : undefined),
          unresolvedAttachments: unresolved !== undefined,
          signature: this.#currentContentSignature(state),
          inputGeneration: this.#observeEditableInput(state),
          onAttachmentsFound: ({ version, manifest, editing, input, attachments }) => {
            const queued = this.#pending;
            const previous = queued ?? (this.#isUnchanged(state) ? this.#lastPersisted : null);
            if (input) {
              this.#restoreEditableInput(state, input, this.#forceDurableOwnerRestore);
            }
            const pending = this.#retainUnresolved(scope);
            pending.version ??= version;
            pending.attachments = attachments;
            if (pending.manifest === undefined && manifest) {
              pending.manifest = manifest;
              const nowEditing = state.chatGoalDraftMode?.action === "edit";
              if (editing !== nowEditing) {
                this.setUnresolvedGoalAttachmentVisibility(nowEditing);
              }
            }
            let receipt: { writeId: string; settling: Promise<boolean> } | undefined;
            if (
              previous?.durable &&
              !previous.incognito &&
              isChatComposerOwnerCurrent(state, previous.owner) &&
              durableComposerScopeIdentity(previous.durable.scope) === pending.scope
            ) {
              const snapshot = this.#snapshot(
                state,
                previous.draftRevision,
                previous.expectedDraftRevision,
              );
              if (snapshot.durable) {
                snapshot.durable.writeId = previous.durable.writeId;
              }
              if (queued) {
                this.#pending = snapshot;
              } else {
                this.#lastPersisted = snapshot;
                if (snapshot.durable && snapshot.draftRevision > snapshot.expectedDraftRevision) {
                  const settling = this.#persistDurable(snapshot.durable);
                  if (settling) {
                    receipt = { writeId: snapshot.durable.writeId, settling };
                  }
                }
              }
            }
            if (input) {
              this.#onRestored();
            }
            return receipt;
          },
          onCurrentWins: (storedRevision, storedWriteId) => {
            const pending = this.#unresolvedFor(scope);
            this.#forceDurableOwnerRestore = false;
            this.#settleAttachments(scope);
            if (storedRevision > this.#latestDraftRevision) {
              this.#latestDraftRevision = nextDraftRevision(storedRevision);
              const snapshot = this.#snapshot(state, this.#latestDraftRevision, storedRevision);
              if (snapshot.durable) {
                snapshot.durable.expectedWriteId = storedWriteId;
              }
              this.#clearTimer();
              this.#persistSnapshot(state, snapshot);
              return;
            }
            const last = this.#lastPersisted;
            if (
              last?.durable?.writeId === storedWriteId &&
              last?.draftRevision === storedRevision
            ) {
              return;
            }
            const retryLocalEdit =
              last?.draftRevision === baseline.draftRevision &&
              last.draftRevision > last.expectedDraftRevision &&
              isChatComposerOwnerCurrent(state, last.owner) &&
              this.#isUnchanged(state);
            const durable = pending ? this.#snapshot(state).durable : baseline.durable;
            if (
              durable &&
              (retryLocalEdit ||
                state.chatMessage ||
                state.chatGoalDraftMode ||
                state.chatReplyTarget ||
                (state.chatAttachments?.length ?? 0) > 0)
            ) {
              void this.#durablePersistence.persist({
                ...durable,
                expectedRevision: storedRevision,
                expectedWriteId: storedWriteId,
              });
            }
          },
        };
      },
      () => ({
        scope: this.#resolveDurableScope(state),
        signature: this.#currentContentSignature(state),
        inputGeneration: this.#observeEditableInput(state),
        revision: this.#forceDurableOwnerRestore ? 0 : this.#latestDraftRevision,
        unresolvedAttachments: this.#unresolvedFor(scope) !== undefined,
      }),
      (draft) => {
        const forceOwnerRestore = this.#forceDurableOwnerRestore;
        this.#forceDurableOwnerRestore = false;
        const visible = state.chatAttachments ?? [];
        const currentGoal = state.chatGoalDraftMode;
        const originals =
          currentGoal?.action === "edit" ? (currentGoal.previousDraft.chatAttachments ?? []) : [];
        const latest = Math.max(this.#latestDraftRevision, draft.revision);
        const localWins = !forceOwnerRestore && (draft.revision < latest || draft.preserveInput);
        const local = localWins ? this.#snapshot(state).durable : undefined;
        const storedVisible = draft.attachmentManifest?.visible ?? [];
        const storedOriginal = draft.attachmentManifest?.original ?? [];
        const mergeMembership = (
          stored: readonly string[],
          initial: readonly string[],
          current: readonly string[],
        ) => [
          ...stored.filter((id) => !initial.includes(id) || current.includes(id)),
          ...current.filter((id) => !initial.includes(id) && !stored.includes(id)),
        ];
        const initialManifest = initialMembership?.manifest;
        const localMembershipWins =
          this.#unresolvedFor(scope)?.manifest === NO_UNHYDRATED_ATTACHMENTS ||
          draft.revision < tabRevision ||
          (initialMembership?.version !== undefined &&
            initialMembership.version === draft.attachmentVersion);
        const desired = localWins
          ? localMembershipWins
            ? local?.attachmentManifest
            : {
                visible: mergeMembership(
                  [
                    ...new Set([
                      ...(currentGoal?.action === "edit" ? [] : storedOriginal),
                      ...storedVisible,
                    ]),
                  ],
                  initialManifest?.visible ?? [],
                  local?.attachmentManifest?.visible ?? visible.map(chatAttachmentDraftId),
                ),
                ...(currentGoal?.action === "edit"
                  ? {
                      original: mergeMembership(
                        draft.goalMode?.action === "edit" ? storedOriginal : storedVisible,
                        initialManifest?.original ?? initialManifest?.visible ?? [],
                        local?.attachmentManifest?.original ?? originals.map(chatAttachmentDraftId),
                      ),
                    }
                  : {}),
              }
          : draft.attachmentManifest;
        if (draft.input && (forceOwnerRestore || !draft.preserveInput)) {
          this.#restoreEditableInput(state, draft.input, forceOwnerRestore);
        }
        const retire = this.#unresolvedFor(scope)?.retire;
        const saved = retire
          ? draft.attachments.filter((attachment) => !retire(attachment))
          : draft.attachments;
        const retired = saved.length !== draft.attachments.length;
        const hydrated = new Map<string, ChatAttachment>();
        for (const attachment of [...saved, ...visible]) {
          const id = chatAttachmentDraftId(attachment);
          if (getChatAttachmentDataUrl(attachment) || !hydrated.has(id)) {
            hydrated.set(id, attachment);
          }
        }
        const retiredIds = new Set(
          draft.attachments.filter((attachment) => retire?.(attachment)).map(chatAttachmentDraftId),
        );
        for (const original of originals) {
          if (!hydrated.has(chatAttachmentDraftId(original))) {
            hydrated.set(chatAttachmentDraftId(original), original);
          }
        }
        const select = (ids: readonly string[]) =>
          ids.flatMap((id) => {
            if (retiredIds.has(id)) {
              return [];
            }
            let attachment = hydrated.get(id);
            if (!attachment) {
              attachment = rememberChatAttachmentDraftPayload(
                { id: generateAttachmentId(), mimeType: "application/octet-stream" },
                id,
              );
              hydrated.set(id, attachment);
            }
            return attachment;
          });
        state.chatAttachments = select(desired?.visible ?? []);
        const goal = state.chatGoalDraftMode;
        if (goal?.action === "edit") {
          goal.previousDraft.chatAttachments = checkpointChatAttachments(
            select(desired?.original ?? desired?.visible ?? []),
          );
        }
        releaseDisplacedChatAttachmentPayloads(
          [...visible, ...draft.attachments],
          [
            state.chatAttachments,
            goal?.action === "edit" ? (goal.previousDraft.chatAttachments ?? []) : [],
          ],
        );
        const missing =
          desired &&
          composerAttachmentIds(desired).some((id) => {
            const attachment = hydrated.get(id);
            return attachment && !retiredIds.has(id) && !getChatAttachmentDataUrl(attachment);
          });
        if (missing && desired) {
          const pending = this.#retainUnresolved(scope);
          pending.manifest = {
            visible: desired.visible.filter((id) => !retiredIds.has(id)),
            ...(desired.original
              ? { original: desired.original.filter((id) => !retiredIds.has(id)) }
              : {}),
          };
          pending.attachments ??= new Map();
        } else {
          this.#settleAttachments(scope);
        }
        this.#pending = null;
        this.#clearTimer();
        const attachmentVersion =
          JSON.stringify(desired) === JSON.stringify(draft.attachmentManifest)
            ? draft.attachmentVersion
            : undefined;
        const fence = this.#durablePersistence.pendingRestoreFence(scope) ?? {
          expectedRevision: draft.revision,
          expectedWriteId: draft.writeId,
        };
        const committed = this.#lastPersisted?.durable;
        const committedWriteId =
          !forceOwnerRestore &&
          !retired &&
          localWins &&
          committed?.revision === latest &&
          committed.writeId === draft.committedWriteId
            ? draft.committedWriteId
            : undefined;
        const adoptedRevision =
          forceOwnerRestore ||
          retired ||
          (localWins && !committedWriteId && latest <= fence.expectedRevision)
            ? nextDraftRevision(latest)
            : latest;
        this.#committedDraftRevision = adoptedRevision;
        this.#latestDraftRevision = adoptedRevision;
        this.#lastPersisted = this.#snapshot(
          state,
          adoptedRevision,
          adoptedRevision,
          attachmentVersion,
        );
        if (this.#lastPersisted.durable) {
          if (committedWriteId) {
            this.#lastPersisted.durable.writeId = committedWriteId;
          } else if (!forceOwnerRestore && !localWins && draft.writeId) {
            this.#lastPersisted.durable.writeId = draft.writeId;
          }
        }
        writeTabSnapshot(state, this.#lastPersisted, attachmentVersion);
        if (
          !committedWriteId &&
          (forceOwnerRestore || localWins || retired) &&
          this.#lastPersisted.durable
        ) {
          void this.#durablePersistence.persist({
            ...this.#lastPersisted.durable,
            ...fence,
          });
        }
        this.#onRestored();
      },
    );
  }
}
