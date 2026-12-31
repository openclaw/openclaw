import type {
  ChatAttachment,
  ChatGoalDraftMode,
  ChatQueueItem,
  ChatReplyTarget,
  HumanMention,
} from "../../lib/chat/chat-types.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import {
  visibleSessionMatches,
  visibleDeliverySessionMatches,
} from "../../lib/sessions/navigation.ts";
import {
  getChatAttachmentDataUrl,
  releaseChatAttachmentPayloads,
  releaseDisplacedChatAttachmentPayloads,
} from "./attachment-payload-store.ts";
import {
  captureChatComposerMemoryFallbackOwnership,
  clearChatComposerMemoryFallback,
  retainChatComposerMemoryFallback,
} from "./chat-composer-memory-fallback.ts";
import { chatOutboxOwner, chatOutboxPaneBinding } from "./chat-outbox-owner.ts";
import { excludeComposerAttachments } from "./chat-queue.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { chatAttachmentDraftSignature } from "./composer-draft.ts";
import { type ChatInputRecall, clearSubmittedChatInput } from "./input-history.ts";
import { isPastedTextAttachment } from "./pasted-text-card.ts";

export function chatSubmitKey(
  host: ChatHost,
  kind: "detached" | "local" | "message" | "queued-edit" | "goal",
  message: string,
  attachments: ChatAttachment[],
  mentions?: readonly HumanMention[],
  replyToId?: string,
): string {
  return JSON.stringify([
    kind,
    host.sessionKey,
    chatAttachmentDraftSignature(message.trim(), attachments, undefined, mentions),
    replyToId,
  ]);
}

export type ChatComposerRetention =
  | "none"
  | "references"
  | "annotations"
  | "all"
  | "draft"
  | { sentIds: ReadonlySet<string> };

function retainsAttachment(retention: ChatComposerRetention, attachment: ChatAttachment) {
  if (typeof retention === "object") {
    return !retention.sentIds.has(attachment.id) && !isPastedTextAttachment(attachment);
  }
  if (retention === "draft") {
    return true;
  }
  return retention === "all"
    ? !isPastedTextAttachment(attachment)
    : retention === "annotations"
      ? Boolean(
          attachment.workContext || attachment.browserAnnotation || attachment.selectionAnnotation,
        )
      : retention === "references" && Boolean(attachment.workContext);
}

export function composerMatchesSubmittedDraft(
  host: ChatHost,
  submittedDraft: string,
  submittedAttachments: ChatAttachment[],
  submittedMentions: readonly HumanMention[] | undefined,
  submittedReplyTarget: ChatReplyTarget | null | undefined,
) {
  return (
    chatAttachmentDraftSignature(
      host.chatMessage,
      host.chatAttachments,
      undefined,
      host.chatMentions,
      host.chatReplyTarget,
    ) ===
      chatAttachmentDraftSignature(
        submittedDraft,
        submittedAttachments,
        undefined,
        submittedMentions,
        submittedReplyTarget,
      ) &&
    host.chatAttachments.every((attachment, index) => {
      const submitted = submittedAttachments[index]!;
      return (
        attachment.workContext === submitted.workContext &&
        getChatAttachmentDataUrl(attachment) === getChatAttachmentDataUrl(submitted)
      );
    })
  );
}

export function clearSubmittedComposerState(
  host: ChatHost,
  submittedDraft: string,
  submittedAttachments: ChatAttachment[],
  submittedMentions: readonly HumanMention[] | undefined,
  submittedReplyTarget: ChatReplyTarget | null | undefined,
  retainAttachments: ChatComposerRetention = "none",
  sentReplyTarget = false,
) {
  if (
    !composerMatchesSubmittedDraft(
      host,
      submittedDraft,
      submittedAttachments,
      submittedMentions,
      submittedReplyTarget,
    )
  ) {
    return {};
  }
  const previousRecall = clearSubmittedChatInput(host);
  if (!previousRecall || sentReplyTarget) {
    host.chatReplyTarget = null;
  }
  const consumed =
    retainAttachments === "draft" ? [] : host.chatAttachments.filter(isPastedTextAttachment);
  host.chatAttachments = host.chatAttachments.filter((attachment) =>
    retainsAttachment(retainAttachments, attachment),
  );
  releaseChatAttachmentPayloads(consumed);
  host.composerDraftChanged?.();
  return {
    retainedAttachments: retainAttachments,
    previousRecall,
    previousAttachments: submittedAttachments,
    previousDraft: submittedDraft,
    previousMentions: submittedMentions,
    previousReplyTarget: submittedReplyTarget,
    restoredReplyTarget: host.chatReplyTarget,
  };
}

export function snapshotChatAttachments(attachments: readonly ChatAttachment[]): ChatAttachment[] {
  return attachments.map((attachment) => {
    const dataUrl = getChatAttachmentDataUrl(attachment);
    return { ...attachment, ...(dataUrl ? { dataUrl } : {}) };
  });
}

export type ChatCommandComposerRecovery = ReturnType<typeof captureChatCommandComposerRecovery>;

function chatCommandRecoveryHost(host: ChatHost): ChatPageHost | undefined {
  return "chatComposerFallbackByScope" in host &&
    typeof host.chatComposerFallbackByScope === "object" &&
    host.chatComposerFallbackByScope !== null
    ? (host as ChatPageHost)
    : undefined;
}

export function captureChatCommandComposerRecovery(
  host: ChatHost,
  scope: StoredChatOutboxScope,
  snapshot?: PendingComposerSnapshot,
) {
  const fallbackHost = chatCommandRecoveryHost(host);
  return {
    client: host.client,
    clientGeneration: host.client?.connectionGeneration,
    owner: host.captureComposerRecoveryOwner?.(),
    ...(snapshot?.previousDraft !== undefined
      ? {
          composer: {
            ...snapshot,
            previousDraft: snapshot.previousDraft,
            previousAttachments: snapshot.previousAttachments ?? [],
            previousGoalDraftMode: host.chatGoalDraftMode,
            ...(fallbackHost
              ? {
                  fallbackOwnership: captureChatComposerMemoryFallbackOwnership(
                    fallbackHost,
                    scope,
                    {
                      message: snapshot.previousDraft,
                      mentions: snapshot.previousMentions,
                      replyTarget: snapshot.previousReplyTarget,
                      attachments: snapshot.previousAttachments ?? [],
                    },
                  ),
                }
              : {}),
          },
        }
      : {}),
    connectionEpoch: host.connectionEpoch,
    sessionKey: host.sessionKey,
    scope,
  };
}

function submittedCommandConnectionIsCurrent(
  host: ChatHost,
  recovery: ChatCommandComposerRecovery,
): boolean {
  return (
    host.client === recovery.client &&
    host.connectionEpoch === recovery.connectionEpoch &&
    host.client?.connectionGeneration === recovery.clientGeneration
  );
}

export function submittedCommandScopeIsVisible(
  host: ChatHost,
  recovery: ChatCommandComposerRecovery,
): boolean {
  return (
    submittedCommandConnectionIsCurrent(host, recovery) &&
    visibleSessionMatches(host, recovery.sessionKey, recovery.scope.agentId)
  );
}

function clearOwnedCommandComposerFallback(
  host: ChatHost,
  recovery: ChatCommandComposerRecovery,
): boolean {
  const ownership = recovery.composer?.fallbackOwnership;
  const owner = recovery.owner ? recovery.owner.resolveOwner() : host;
  if (
    !owner ||
    !submittedCommandConnectionIsCurrent(host, recovery) ||
    owner.client !== recovery.client
  ) {
    return false;
  }
  const fallbackHost = chatCommandRecoveryHost(owner);
  return fallbackHost ? clearChatComposerMemoryFallback(fallbackHost, ownership) : false;
}

function composerRetainsSubmittedAttachments(
  host: ChatHost,
  submittedAttachments?: readonly ChatAttachment[],
  retention: ChatComposerRetention = "annotations",
): boolean {
  const retained = submittedAttachments?.filter((attachment) =>
    retainsAttachment(retention, attachment),
  );
  return Boolean(
    retained?.length &&
    retained.length === host.chatAttachments.length &&
    retained.every(
      (attachment, index) =>
        attachment.id === host.chatAttachments[index]?.id &&
        attachment.browserAnnotation === host.chatAttachments[index]?.browserAnnotation &&
        attachment.selectionAnnotation === host.chatAttachments[index]?.selectionAnnotation &&
        attachment.workContext === host.chatAttachments[index]?.workContext,
    ),
  );
}

function restoreFailedCommandComposer(
  host: ChatHost,
  recovery: ChatCommandComposerRecovery,
): boolean {
  const composer = recovery.composer;
  if (!composer) {
    return true;
  }
  const owner = recovery.owner ? recovery.owner.resolveOwner() : host;
  if (
    !owner ||
    owner.client !== recovery.client ||
    !submittedCommandConnectionIsCurrent(host, recovery)
  ) {
    return false;
  }
  const fallbackHost = chatCommandRecoveryHost(owner);
  if (
    owner.canRestoreComposer?.() === false ||
    !visibleSessionMatches(owner, recovery.sessionKey, recovery.scope.agentId)
  ) {
    if (!fallbackHost) {
      return composer.previousAttachments.length === 0;
    }
    const ownership = retainChatComposerMemoryFallback(fallbackHost, recovery.scope, {
      message: composer.previousDraft,
      mentions: composer.previousMentions,
      replyTarget: composer.previousReplyTarget,
      attachments: composer.previousAttachments,
    });
    composer.fallbackOwnership = ownership;
    return composer.previousAttachments.length === 0 || ownership !== undefined;
  }
  if (canRestoreComposer(owner, composer)) {
    restoreComposer(owner, composer);
    return true;
  }
  clearOwnedCommandComposerFallback(host, recovery);
  return false;
}

export function settleChatCommandComposer(
  host: ChatHost,
  recovery: ChatCommandComposerRecovery,
  completed: boolean,
  attachments: readonly ChatAttachment[] | undefined,
): void {
  if (completed) {
    clearOwnedCommandComposerFallback(host, recovery);
  } else if (restoreFailedCommandComposer(host, recovery)) {
    return;
  }
  if (attachments?.length) {
    const owner = recovery.owner?.resolveOwner();
    const retainedAttachments: ChatAttachment[][] = [];
    for (const candidate of owner && owner !== host ? [host, owner] : [host]) {
      retainedAttachments.push(candidate.chatAttachments);
      for (const fallback of Object.values(
        chatCommandRecoveryHost(candidate)?.chatComposerFallbackByScope ?? {},
      )) {
        retainedAttachments.push(fallback.attachments);
      }
    }
    const stagedIds = recovery.owner?.retainedAttachmentIds(attachments);
    releaseDisplacedChatAttachmentPayloads(
      attachments.filter((attachment) => !stagedIds?.has(attachment.id)),
      retainedAttachments,
    );
  }
}

export type PendingComposerSnapshot = {
  retainedAttachments?: ChatComposerRetention;
  previousRecall?: ChatInputRecall;
  previousAttachments?: ChatAttachment[];
  previousDraft?: string;
  previousMentions?: readonly HumanMention[];
  previousReplyTarget?: ChatReplyTarget | null;
  restoredReplyTarget?: ChatReplyTarget | null;
  previousGoalDraftMode?: ChatGoalDraftMode | null;
};

function canRestoreComposer(host: ChatHost, snapshot: PendingComposerSnapshot) {
  const restored = snapshot.previousRecall?.draft;
  return (
    snapshot.previousDraft !== undefined &&
    (restored
      ? !host.chatInputRecall &&
        host.chatMessage === restored.chatMessage &&
        host.chatMentions === restored.chatMentions &&
        (host.chatReplyTarget ?? null) === (snapshot.restoredReplyTarget ?? null)
      : !host.chatMessage.trim() && !host.chatReplyTarget) &&
    (!host.chatGoalDraftMode || host.chatGoalDraftMode === snapshot.previousGoalDraftMode) &&
    (host.chatAttachments.length === 0 ||
      composerRetainsSubmittedAttachments(
        host,
        snapshot.previousAttachments,
        snapshot.retainedAttachments,
      ))
  );
}

function restoreComposer(host: ChatHost, snapshot: PendingComposerSnapshot) {
  host.chatMessage = snapshot.previousDraft ?? "";
  host.chatMentions = snapshot.previousMentions ?? [];
  host.chatInputRecall = snapshot.previousRecall;
  host.chatReplyTarget = snapshot.previousReplyTarget ?? null;
  if (snapshot.previousAttachments?.length) {
    host.chatAttachments = snapshot.previousAttachments;
  }
  host.composerDraftChanged?.();
}

export function isLiveSubmitPane(host: ChatHost) {
  return (
    chatOutboxPaneBinding(host) !== null &&
    host.isSubmitPanePresented?.() !== false &&
    host.canRestoreComposer?.() !== false
  );
}

export function restoreWaitingChatComposer(host: ChatHost, recovery: ChatCommandComposerRecovery) {
  const { composer } = recovery;
  const target = recovery.owner ? recovery.owner.resolveOwner() : host;
  if (
    !composer ||
    !target ||
    !isLiveSubmitPane(target) ||
    !submittedCommandScopeIsVisible(target, recovery) ||
    (!composer.previousRecall && Boolean(target.chatMessage || target.chatMentions?.length)) ||
    !canRestoreComposer(target, composer)
  ) {
    return false;
  }
  restoreComposer(target, composer);
  return target;
}

export function cancelChatDelivery(
  host: ChatHost,
  item: ChatQueueItem,
  snapshot: PendingComposerSnapshot,
): boolean {
  const restore = canRestoreComposer(host, snapshot);
  const removed = chatOutboxOwner(host).remove(host, item.id);
  if (!removed) {
    return false;
  }
  if (restore) {
    restoreComposer(host, snapshot);
  }
  if (!restore || !snapshot.previousAttachments?.length) {
    releaseChatAttachmentPayloads(excludeComposerAttachments(host, removed.attachments));
  }
  return true;
}

export function restoreRejectedChatDelivery(
  host: ChatHost,
  item: ChatQueueItem,
  snapshot: PendingComposerSnapshot & { routingSessionKey?: string } = {},
): boolean {
  return (
    host.canRestoreComposer?.() === true &&
    visibleDeliverySessionMatches(
      host,
      { sessionKey: item.sessionKey ?? host.sessionKey, agentId: item.agentId },
      item.routingSessionKey,
      snapshot.routingSessionKey,
    ) &&
    canRestoreComposer(host, snapshot) &&
    cancelChatDelivery(host, item, snapshot)
  );
}
