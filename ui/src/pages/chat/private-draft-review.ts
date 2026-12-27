import { createGatewayControlUiReloadOptions } from "../../app/gateway-control-ui-reload.ts";
import { retryStaleChunkReloadWhenReachable } from "../../app/stale-chunk-reload.ts";
import { t } from "../../i18n/index.ts";
import { registerChatPrivateDraftReviewEnglish } from "../../i18n/locales/en-chat-private-draft-review.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { showToast } from "../../lib/toast.ts";
import {
  releaseChatAttachmentPayloads,
  releaseDisplacedChatAttachmentPayloads,
} from "./attachment-payload-store.ts";
import type { ChatOutboxReloadBinding } from "./chat-outbox-reload-recovery.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import type { ChatAttachmentReadLifecycle } from "./components/chat-attachment-reads.ts";
import {
  type PrivateComposerDraft,
  reviewPrivateComposerDraft,
} from "./components/private-composer-recovery-dialog.tsx";

registerChatPrivateDraftReviewEnglish();

export async function recoverPrivateDraft(
  state: ChatPageHost,
  fallback: [string, ChatPageHost["chatComposerFallbackByScope"][string]] | undefined,
  reads: ChatAttachmentReadLifecycle,
  draft: PrivateComposerDraft,
  publishStateEffects: () => void,
  retryReload: ReturnType<NonNullable<ChatPageHost["captureComposerRecoveryReload"]>> | undefined,
): Promise<void> {
  const { attachments, isCurrent, signal } = draft;
  if (
    signal.aborted ||
    !isCurrent() ||
    !(await reviewPrivateComposerDraft(draft)) ||
    !isCurrent()
  ) {
    return;
  }
  if (fallback) {
    const next = { ...state.chatComposerFallbackByScope };
    delete next[fallback[0]];
    state.chatComposerFallbackByScope = next;
  } else {
    reads.abortReads();
    state.chatAttachments = [];
    state.chatGoalDraftMode = null;
    state.chatReplyTarget = null;
    state.handleChatDraftChange("", []);
  }
  const retained = state.captureComposerRecoveryOwner?.()?.retainedAttachmentIds(attachments);
  releaseDisplacedChatAttachmentPayloads(
    attachments.filter((attachment) => !retained?.has(attachment.id)),
    [
      state.chatAttachments,
      ...Object.values(state.chatComposerFallbackByScope).map((item) => item.attachments),
    ],
  );
  publishStateEffects();
  await retryReload?.();
}

export async function reviewOutboxDraft(
  binding: ChatOutboxReloadBinding,
  item: ChatQueueItem,
  isCurrent: () => boolean,
  signal: AbortSignal,
  discard: () => ChatQueueItem | null,
  retainedIds: () => ReadonlySet<string>,
) {
  const reload = createGatewayControlUiReloadOptions(binding.gateway);
  const confirmed = await reviewPrivateComposerDraft({
    text: item.text,
    attachments: item.attachments ?? [],
    hasGoal: false,
    pendingReads: 0,
    labels: {
      title: t("chat.queue.memoryOnlyTitle"),
      description: t("chat.queue.memoryOnlyDescription"),
      text: t("chat.queue.memoryOnlyText"),
      discard: t("chat.queue.memoryOnlyDiscard"),
    },
    isCurrent,
    signal,
  });
  if (!confirmed || !isCurrent()) {
    return;
  }
  const removed = discard();
  if (!removed) {
    showToast({ severity: "error", message: t("chat.queue.memoryOnlyChanged") });
    return;
  }
  const attachments = removed.attachments ?? [];
  const retained = new Set([...retainedIds(), ...binding.retainedAttachmentIds(attachments)]);
  releaseChatAttachmentPayloads(attachments.filter((attachment) => !retained.has(attachment.id)));
  await retryStaleChunkReloadWhenReachable({ timeoutMs: 0, ...reload });
}
