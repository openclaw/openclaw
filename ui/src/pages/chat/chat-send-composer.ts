import { shouldForwardModelCommandToServer } from "../../../../src/auto-reply/commands-registry.shared.js";
import type {
  ChatAttachment,
  ChatGoalDraftMode,
  ChatQueueItem,
  ChatReplyTarget,
  HumanMention,
} from "../../lib/chat/chat-types.ts";
import { parseSlashCommand } from "../../lib/chat/commands.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import { visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import {
  releaseChatAttachmentPayloads,
  releaseDisplacedChatAttachmentPayloads,
} from "./attachment-payload-store.ts";
import { shouldQueueLocalSlashCommand } from "./chat-commands.ts";
import {
  captureChatComposerMemoryFallbackOwnership,
  clearChatComposerMemoryFallback,
  ownsChatComposerMemoryFallback,
  retainChatComposerMemoryFallback,
} from "./chat-composer-memory-fallback.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { excludeComposerAttachments } from "./chat-queue.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { chatAttachmentDraftSignature } from "./composer-draft.ts";
import { resetChatInputHistoryNavigation } from "./input-history.ts";
import { isPastedTextAttachment } from "./pasted-text-card.ts";

export function chatSubmitKey(
  host: ChatHost,
  kind: "detached" | "local" | "message" | "queued-edit" | "goal",
  message: string,
  attachments: ChatAttachment[],
  mentions?: readonly HumanMention[],
): string {
  return JSON.stringify([
    kind,
    host.sessionKey,
    chatAttachmentDraftSignature(message.trim(), attachments, undefined, mentions),
  ]);
}

export type ChatComposerRetention = "none" | "references" | "annotations" | "all";

export function executesLocalCommand(parsed: ReturnType<typeof parseSlashCommand>) {
  return (
    parsed?.command.executeLocal &&
    !(parsed.command.key === "model" && shouldForwardModelCommandToServer(parsed.args))
  );
}

export function chatCommandRetention(
  parsed: ReturnType<typeof parseSlashCommand>,
): ChatComposerRetention {
  if (!parsed) {
    return "none";
  }
  const key = parsed.command.key;
  if (
    key === "btw" ||
    (executesLocalCommand(parsed) &&
      (key === "fork" || key === "export-session" || shouldQueueLocalSlashCommand(key)))
  ) {
    return "all";
  }
  return !executesLocalCommand(parsed) || key === "steer" || key === "redirect"
    ? "annotations"
    : "references";
}

export function retainsAttachment(retention: ChatComposerRetention, attachment: ChatAttachment) {
  return retention === "all"
    ? !isPastedTextAttachment(attachment)
    : retention === "annotations"
      ? Boolean(
          attachment.workContext || attachment.browserAnnotation || attachment.selectionAnnotation,
        )
      : retention === "references" && Boolean(attachment.workContext);
}

export function clearSubmittedComposerState(
  host: ChatHost,
  submittedDraft: string,
  submittedAttachments: ChatAttachment[],
  submittedMentions: readonly HumanMention[] | undefined,
  submittedReplyTarget: ChatReplyTarget | null | undefined,
  retainAttachments: ChatComposerRetention = "none",
) {
  if (
    chatAttachmentDraftSignature(
      host.chatMessage,
      host.chatAttachments,
      undefined,
      host.chatMentions,
      host.chatReplyTarget,
    ) !==
    chatAttachmentDraftSignature(
      submittedDraft,
      submittedAttachments,
      undefined,
      submittedMentions,
      submittedReplyTarget,
    )
  ) {
    return {};
  }
  host.chatMessage = "";
  host.chatMentions = [];
  host.chatReplyTarget = null;
  const consumed = host.chatAttachments.filter(isPastedTextAttachment);
  host.chatAttachments = host.chatAttachments.filter((attachment) =>
    retainsAttachment(retainAttachments, attachment),
  );
  releaseChatAttachmentPayloads(consumed);
  resetChatInputHistoryNavigation(host);
  host.composerDraftChanged?.();
  return {
    retainedAttachments: retainAttachments,
    previousAttachments: submittedAttachments,
    previousDraft: submittedDraft,
    previousMentions: submittedMentions,
    previousReplyTarget: submittedReplyTarget,
  };
}

export { snapshotChatAttachments } from "./attachment-payload-store.ts";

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
    visibleSessionMatches(host, recovery.scope.sessionKey, recovery.scope.agentId)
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

function commandComposerFallbackRetainsAttachments(
  host: ChatHost,
  recovery: ChatCommandComposerRecovery,
): boolean {
  const ownership = recovery.composer?.fallbackOwnership;
  const owner = recovery.owner ? recovery.owner.resolveOwner() : host;
  const fallbackHost = owner && chatCommandRecoveryHost(owner);
  return Boolean(
    ownership && fallbackHost && ownsChatComposerMemoryFallback(fallbackHost, ownership),
  );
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
  if (!submittedCommandConnectionIsCurrent(host, recovery)) {
    return (
      composer.previousAttachments.length === 0 ||
      commandComposerFallbackRetainsAttachments(host, recovery)
    );
  }
  const owner = recovery.owner ? recovery.owner.resolveOwner() : host;
  if (!owner) {
    return false;
  }
  if (owner.client !== recovery.client) {
    return (
      composer.previousAttachments.length === 0 ||
      commandComposerFallbackRetainsAttachments(host, recovery)
    );
  }
  const fallbackHost = chatCommandRecoveryHost(owner);
  if (
    owner.canRestoreComposer?.() === false ||
    !visibleSessionMatches(owner, recovery.scope.sessionKey, recovery.scope.agentId)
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
  if (
    owner.chatAttachments.length > 0 &&
    !composerRetainsSubmittedAttachments(
      owner,
      composer.previousAttachments,
      composer.retainedAttachments,
    )
  ) {
    clearOwnedCommandComposerFallback(host, recovery);
    return composer.previousAttachments.length === 0;
  }
  const restorePlan = strictComposerRestore(owner, composer);
  restorePlan.apply();
  const retained = composer.previousAttachments.length === 0 || restorePlan.attachments;
  if (!restorePlan.complete) {
    clearOwnedCommandComposerFallback(host, recovery);
  }
  return retained;
}

export function settleChatCommandComposer(
  host: ChatHost,
  recovery: ChatCommandComposerRecovery,
  completed: boolean,
  attachments: readonly ChatAttachment[] | undefined,
): void {
  if (completed && submittedCommandConnectionIsCurrent(host, recovery)) {
    clearOwnedCommandComposerFallback(host, recovery);
  }
  const retained = completed
    ? commandComposerFallbackRetainsAttachments(host, recovery)
    : restoreFailedCommandComposer(host, recovery);
  if (!retained) {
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
    const stagedIds = recovery.owner?.retainedAttachmentIds(attachments ?? []);
    releaseDisplacedChatAttachmentPayloads(
      attachments?.filter((attachment) => !stagedIds?.has(attachment.id)) ?? [],
      retainedAttachments,
    );
  }
}

export type PendingComposerSnapshot = {
  retainedAttachments?: ChatComposerRetention;
  previousAttachments?: ChatAttachment[];
  previousDraft?: string;
  previousMentions?: readonly HumanMention[];
  previousReplyTarget?: ChatReplyTarget | null;
  previousGoalDraftMode?: ChatGoalDraftMode | null;
};

function strictComposerRestore(host: ChatHost, snapshot: PendingComposerSnapshot) {
  const composerBlank =
    !host.chatMessage.trim() &&
    !host.chatReplyTarget &&
    (!host.chatGoalDraftMode || host.chatGoalDraftMode === snapshot.previousGoalDraftMode) &&
    (host.chatAttachments.length === 0 ||
      composerRetainsSubmittedAttachments(
        host,
        snapshot.previousAttachments,
        snapshot.retainedAttachments,
      ));
  const attachments = Boolean(snapshot.previousAttachments?.length && composerBlank);
  const draft = snapshot.previousDraft != null && composerBlank;
  return {
    attachments,
    complete:
      (!snapshot.previousDraft?.trim() || draft) &&
      (!snapshot.previousAttachments?.length || attachments),
    apply() {
      if (draft) {
        host.chatMessage = snapshot.previousDraft ?? "";
        host.chatMentions = snapshot.previousMentions ?? [];
        host.chatReplyTarget = snapshot.previousReplyTarget ?? null;
      }
      if (attachments) {
        host.chatAttachments = snapshot.previousAttachments ?? [];
      }
      if (draft || attachments) {
        host.composerDraftChanged?.();
      }
    },
  };
}

export function cancelChatDelivery(
  host: ChatHost,
  item: ChatQueueItem,
  snapshot: PendingComposerSnapshot,
): boolean {
  const plan = strictComposerRestore(host, snapshot);
  const removed = chatOutboxOwner(host).remove(host, item.id);
  if (!removed) {
    return false;
  }
  plan.apply();
  if (!plan.attachments) {
    releaseChatAttachmentPayloads(excludeComposerAttachments(host, removed.attachments));
  }
  return true;
}

export function restoreRejectedChatDelivery(
  host: ChatHost,
  item: ChatQueueItem,
  snapshot: PendingComposerSnapshot = {},
): boolean {
  const plan = strictComposerRestore(host, snapshot);
  return (
    host.canRestoreComposer?.() === true &&
    visibleSessionMatches(host, item.sessionKey ?? host.sessionKey, item.agentId) &&
    (snapshot.previousDraft !== undefined || snapshot.previousAttachments !== undefined) &&
    plan.complete &&
    cancelChatDelivery(host, item, snapshot)
  );
}
