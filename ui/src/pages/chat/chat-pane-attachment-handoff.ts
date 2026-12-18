import { chatInputOwnerForContext, type ChatInputRegion } from "../../app/chat-input-owner.ts";
import type { ApplicationContext } from "../../app/context.ts";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import { storedChatOutboxScopeKey } from "../../lib/chat/outbox-store-scope.ts";
import { storageTargetForGateway } from "../../lib/chat/outbox-store.ts";
import { resolveUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import { takeCreatedComposer } from "../new-session/creation-composer-registry.ts";
import type { CreationComposerTransfer } from "../new-session/creation-composer.ts";
import {
  releaseChatAttachmentPayloads,
  releaseDisplacedChatAttachmentPayloads,
} from "./attachment-payload-store.ts";
import { goalEditAttachmentReads } from "./chat-goal-attachment-checkpoint.ts";
import type { ChatComposerRecoveryOwner } from "./chat-send-contract.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import type { ChatAttachmentReadLifecycle } from "./components/chat-attachment-reads.ts";
import { reviewPrivateComposerDraft } from "./components/private-composer-recovery-dialog.tsx";
import { loadChatComposerState } from "./composer-draft-storage.ts";
import { reportChatComposerDraftStorageError } from "./composer-persistence-feedback.ts";
import {
  isIncognitoComposerScope,
  isChatComposerOwnerCurrent,
  type captureChatComposerOwner,
} from "./composer-persistence-state.ts";
import type { ChatComposerPersistence } from "./composer-persistence.ts";
import { connectCreatedComposerQueue } from "./creation-composer-recovery.ts";
import { activeChatInputRecall, chatDraftForPersistence } from "./input-history.ts";
import { publishQueuedMessageEdit } from "./queued-message-edit.ts";
import type { ChatSplitLayout } from "./split-layout-types.ts";
import { visiblePanesOf } from "./split-layout.ts";

export type ChatAttachmentGatewayOwner = ApplicationContext["gateway"]["snapshot"]["client"];

type ComposerPresentation = {
  state: () => ChatPageHost | undefined;
  owner: () => ChatAttachmentGatewayOwner;
  persistence: ChatComposerPersistence;
  region: () => ChatInputRegion;
  presented: () => boolean;
  takeAttachmentReads: () => ChatAttachmentReadLifecycle;
  adoptAttachmentReads: (reads: ChatAttachmentReadLifecycle) => void;
};
type ComposerOwnerScope = {
  owner: NonNullable<ChatAttachmentGatewayOwner>;
  gatewayOwner: string;
  recoveryScope: string;
  scopeKey: string;
};
const composerPresentations = new WeakMap<ApplicationContext, Set<ChatPaneComposerHandoff>>();

export class ChatPaneComposerHandoff {
  private readonly presentations: Set<ChatPaneComposerHandoff>;
  private scope: ComposerOwnerScope | null;
  private ownsComposer = true;
  private custody = Symbol("chat-composer-custody");
  private createdTransfer: CreationComposerTransfer | undefined;

  constructor(
    private readonly context: ApplicationContext,
    private readonly host: ComposerPresentation,
  ) {
    let presentations = composerPresentations.get(context);
    if (!presentations) {
      presentations = new Set();
      composerPresentations.set(context, presentations);
    }
    this.presentations = presentations;
    this.scope = this.currentScope();
    presentations.add(this);
  }

  static retainedAttachmentIds(
    context: ApplicationContext,
    attachments: readonly ChatAttachment[],
  ): ReadonlySet<string> {
    const retained = new Set(context.chatAttachmentHandoff.retainedAttachmentIds(attachments));
    for (const presentation of composerPresentations.get(context) ?? []) {
      const state = presentation.host.state();
      if (!state) {
        continue;
      }
      const references = [
        ...state.chatAttachments,
        ...Object.values(state.chatComposerFallbackByScope).flatMap((draft) => draft.attachments),
        ...(state.chatQueuedEdit?.attachments ?? []),
      ];
      for (const { id } of references) {
        retained.add(id);
      }
    }
    return retained;
  }

  claim(): void {
    if (!this.host.presented()) {
      return;
    }
    const scope = this.currentScope();
    const source = this.otherRegion(scope).find((candidate) => candidate.ownsComposer);
    source?.transferTo(this);
    if (!this.ownsComposer) {
      this.host.persistence.restore();
      this.host.persistence.start();
      this.ownsComposer = true;
    }
    this.scope = scope;
    this.presentations.delete(this);
    this.presentations.add(this);
  }

  adoptCreatedComposer(): (() => void) | undefined {
    const state = this.host.state();
    if (
      !state ||
      !this.host.presented() ||
      chatInputOwnerForContext(this.context).current !== this.host.region() ||
      this.captureOwner()?.resolveOwner() !== state
    ) {
      return undefined;
    }
    const transfer = takeCreatedComposer(this.context, state.sessionKey, state.client);
    if (!transfer || this.createdTransfer === transfer) {
      return undefined;
    }
    this.createdTransfer = transfer;
    if (transfer.claimDraft()) {
      state.chatMessage = transfer.draft;
      state.chatMentions = transfer.mentions;
      state.chatAttachments = transfer.attachments;
      this.host.adoptAttachmentReads(transfer.reads);
      this.host.persistence.schedule("replace");
    }
    return connectCreatedComposerQueue(this.context, state, transfer);
  }

  captureOwner(): ChatComposerRecoveryOwner | undefined {
    const scope = this.currentScope();
    if (!scope) {
      return undefined;
    }
    const custody = this.custody;
    const resolveOwner = () => {
      const candidates = [this, ...[...this.presentations].toReversed()];
      for (const candidate of candidates) {
        if (
          !this.presentations.has(candidate) ||
          !candidate.ownsComposer ||
          candidate.custody !== custody
        ) {
          continue;
        }
        const current = candidate.currentScope();
        if (
          current &&
          (current.owner === scope.owner || current.owner.recoveryScopeReady) &&
          candidate.matchesScope({ ...scope, owner: current.owner })
        ) {
          return candidate.host.state();
        }
      }
      return undefined;
    };
    return {
      resolveOwner,
      retainedAttachmentIds: (attachments) =>
        this.context.chatAttachmentHandoff.retainedAttachmentIds(attachments),
    };
  }

  dispose(): void {
    if (this.ownsComposer) {
      const candidates = this.otherRegion(this.currentScope());
      const target = candidates.find((candidate) => candidate.host.presented()) ?? candidates[0];
      if (target) {
        this.transferTo(target);
      }
    }
    this.presentations.delete(this);
  }

  private currentScope(): ComposerOwnerScope | null {
    const state = this.host.state();
    const captured = this.host.persistence.presentationOwner;
    if (
      state &&
      captured?.recoveryScope &&
      !isChatComposerOwnerCurrent(
        { settings: state.settings, client: state.client, connected: false },
        captured,
      )
    ) {
      return null;
    }
    const owner = this.host.owner();
    const recoveryScope = owner?.recoveryScope;
    return state && owner && state.client === owner && recoveryScope
      ? {
          owner,
          gatewayOwner: storageTargetForGateway(state.settings.gatewayUrl).gatewayOwner,
          recoveryScope,
          scopeKey: storedChatOutboxScopeKey(
            resolveUiConversationIdentity(state, state.sessionKey),
          ),
        }
      : null;
  }

  private otherRegion(scope: ComposerOwnerScope | null): ChatPaneComposerHandoff[] {
    return [...this.presentations]
      .toReversed()
      .filter(
        (candidate) =>
          candidate.host.region() !== this.host.region() && candidate.matchesScope(scope),
      );
  }

  private matchesScope(scope: ComposerOwnerScope | null): boolean {
    const captured = this.scope;
    const current = this.currentScope();
    return Boolean(
      scope &&
      captured &&
      current &&
      current.owner === scope.owner &&
      captured.gatewayOwner === scope.gatewayOwner &&
      captured.recoveryScope === scope.recoveryScope &&
      captured.scopeKey === scope.scopeKey &&
      (current.owner === captured.owner || current.owner.recoveryScopeReady) &&
      current.gatewayOwner === captured.gatewayOwner &&
      current.recoveryScope === captured.recoveryScope &&
      current.scopeKey === captured.scopeKey,
    );
  }

  private transferTo(target: ChatPaneComposerHandoff): void {
    const sourceState = this.host.state();
    const targetState = target.host.state();
    if (!sourceState || !targetState || !this.matchesScope(target.currentScope())) {
      return;
    }
    this.host.persistence.stop();
    target.host.persistence.stop();
    const attachments = sourceState.chatAttachments;
    const fallbacks = sourceState.chatComposerFallbackByScope;
    releaseDisplacedChatAttachmentPayloads(
      [
        targetState.chatAttachments,
        ...Object.values(targetState.chatComposerFallbackByScope).map(
          (fallback) => fallback.attachments,
        ),
      ].flat(),
      [attachments, ...Object.values(fallbacks).map((fallback) => fallback.attachments)],
    );
    targetState.chatMessage = sourceState.chatMessage;
    const recall = activeChatInputRecall(sourceState);
    targetState.chatInputRecall = recall && {
      ...recall,
      sessionKey: targetState.sessionKey,
      pending: undefined,
    };
    targetState.chatMentions = sourceState.chatMentions;
    targetState.chatGoalDraftMode = sourceState.chatGoalDraftMode;
    targetState.chatReplyTarget = sourceState.chatReplyTarget;
    targetState.chatQueuedEdit = sourceState.chatQueuedEdit;
    targetState.chatAttachments = attachments;
    targetState.chatComposerFallbackByScope = fallbacks;
    sourceState.chatMessage = "";
    sourceState.chatInputRecall = undefined;
    sourceState.chatMentions = [];
    sourceState.chatGoalDraftMode = null;
    sourceState.chatReplyTarget = null;
    sourceState.chatQueuedEdit = null;
    sourceState.chatAttachments = [];
    sourceState.chatComposerFallbackByScope = {};
    target.host.adoptAttachmentReads(this.host.takeAttachmentReads());
    this.ownsComposer = false;
    target.ownsComposer = true;
    target.custody = this.custody;
    target.scope = target.currentScope();
    target.host.persistence.start(this.host.persistence.captureAttachmentCustody());
    publishQueuedMessageEdit(sourceState);
    publishQueuedMessageEdit(targetState);
    sourceState.composerDraftChanged?.();
    targetState.composerDraftChanged?.();
  }
}

function handoffKey(paneId: string, state: ChatPageHost, owner: ChatAttachmentGatewayOwner) {
  return {
    owner,
    paneId,
    scopeKey: storedChatOutboxScopeKey(resolveUiConversationIdentity(state, state.sessionKey)),
  };
}

export function restorePaneStagedAttachments(
  context: ApplicationContext,
  paneId: string,
  state: ChatPageHost,
  owner: ChatAttachmentGatewayOwner,
) {
  const restored = context.chatAttachmentHandoff.consume(handoffKey(paneId, state, owner));
  if (!restored) {
    return undefined;
  }
  const current =
    restored.draftRevision === undefined ||
    restored.draftRevision >=
      loadChatComposerState(state, state.sessionKey).revisions.latestAttempt;
  if (current && restored.draftRevision !== undefined) {
    state.chatMessage = restored.message ?? "";
    state.chatMentions = restored.mentions;
    state.chatGoalDraftMode = restored.goalMode ?? null;
    state.chatReplyTarget = restored.replyTarget ?? null;
  }
  const currentIds = new Set(state.chatAttachments.map((attachment) => attachment.id));
  state.chatAttachments = [
    ...state.chatAttachments,
    ...(current ? restored.attachments.filter((attachment) => !currentIds.has(attachment.id)) : []),
  ];
  const displaced = Object.entries(restored.fallbacks)
    .filter(([scopeKey]) => Object.hasOwn(state.chatComposerFallbackByScope, scopeKey))
    .flatMap(([, fallback]) => fallback.attachments);
  state.chatComposerFallbackByScope = {
    ...restored.fallbacks,
    ...state.chatComposerFallbackByScope,
  };
  const currentFallback =
    state.chatComposerFallbackByScope[handoffKey(paneId, state, owner).scopeKey];
  if (current && currentFallback?.storageFailed) {
    reportChatComposerDraftStorageError(state);
  }
  releaseDisplacedChatAttachmentPayloads(
    [...displaced, ...(!current ? restored.attachments : [])],
    [
      state.chatAttachments,
      ...Object.values(state.chatComposerFallbackByScope).map((fallback) => fallback.attachments),
    ],
  );
  return current ? restored : undefined;
}

export function preparePaneStagedAttachments(
  context: ApplicationContext,
  paneId: string,
  state: ChatPageHost,
  owner: ChatAttachmentGatewayOwner,
  draftRevision: number,
  presentationOwner?: ReturnType<typeof captureChatComposerOwner>,
  persistence?: ChatComposerPersistence,
  reads?: ChatAttachmentReadLifecycle,
): void {
  if (
    presentationOwner &&
    !isChatComposerOwnerCurrent(
      { settings: state.settings, client: state.client, connected: false },
      presentationOwner,
    )
  ) {
    return;
  }
  const draft = chatDraftForPersistence(state);
  context.chatAttachmentHandoff.prepare({
    reviewPrivateDraft: reviewPrivateComposerDraft,
    ...handoffKey(paneId, state, owner),
    attachments: state.chatAttachments,
    fallbacks: state.chatComposerFallbackByScope,
    message: draft.chatMessage,
    mentions: draft.chatMentions,
    goalMode: state.chatGoalDraftMode,
    replyTarget: state.chatReplyTarget,
    draftRevision,
    attachmentCustody: persistence?.captureAttachmentCustody(),
    attachmentReads: reads?.checkpoint(state.chatAttachments),
    incognito: isIncognitoComposerScope(
      state,
      resolveUiConversationIdentity(state, state.sessionKey),
    ),
  });
}

export function discardStateStagedAttachments(state: ChatPageHost | undefined): void {
  if (!state) {
    return;
  }
  releaseChatAttachmentPayloads(state.chatAttachments);
  for (const fallback of Object.values(state.chatComposerFallbackByScope)) {
    releaseChatAttachmentPayloads(fallback.attachments);
    fallback.attachments = [];
  }
  state.chatAttachments = [];
}

export function replacePaneStagedAttachmentGatewayOwner(
  context: ApplicationContext,
  paneId: string,
  state: ChatPageHost | undefined,
  previousOwner: ChatAttachmentGatewayOwner,
  nextOwner: ChatAttachmentGatewayOwner,
  persistence: ChatComposerPersistence,
  reads?: ChatAttachmentReadLifecycle,
): ChatAttachmentGatewayOwner {
  if (!nextOwner || previousOwner === nextOwner) {
    return previousOwner;
  }
  if (state) {
    const isBrowserAnnotation = (attachment: ChatAttachment) =>
      Boolean(attachment.browserAnnotation);
    reads?.retireBrowserAnnotations();
    persistence.retireUnresolvedAttachments(isBrowserAnnotation);
    const dropAnnotations = (attachments: readonly ChatAttachment[]) => {
      releaseChatAttachmentPayloads(attachments.filter(isBrowserAnnotation));
      return attachments.filter((attachment) => !isBrowserAnnotation(attachment));
    };
    const dropGoalAnnotations = (mode: ChatPageHost["chatGoalDraftMode"]) => {
      if (mode?.action !== "edit") {
        return;
      }
      if (mode.previousDraft.chatAttachments) {
        mode.previousDraft.chatAttachments = dropAnnotations(mode.previousDraft.chatAttachments);
      }
      const slots = goalEditAttachmentReads.get(mode);
      if (slots?.some(({ selection }) => selection?.browserAnnotation)) {
        goalEditAttachmentReads.set(
          mode,
          slots.filter(({ selection }) => !selection?.browserAnnotation),
        );
      }
    };
    state.chatAttachments = dropAnnotations(state.chatAttachments);
    dropGoalAnnotations(state.chatGoalDraftMode);
    for (const fallback of Object.values(state.chatComposerFallbackByScope)) {
      fallback.attachments = dropAnnotations(fallback.attachments);
      dropGoalAnnotations(fallback.goalMode);
    }
    state.composerDraftChanged?.();
  }
  context.chatAttachmentHandoff.clearPane(paneId);
  return nextOwner;
}

type StagedAttachmentPane = {
  paneId?: string;
  resumeStagedAttachments?: () => void;
};

export function resumeStagedPanes(
  panes: Iterable<StagedAttachmentPane>,
  layout: ChatSplitLayout,
  narrow: boolean,
): void {
  const visiblePaneIds = new Set(visiblePanesOf(layout, narrow).map((pane) => pane.id));
  for (const pane of panes) {
    if (pane.paneId && visiblePaneIds.has(pane.paneId)) {
      pane.resumeStagedAttachments?.();
    }
  }
}
