import { composerRetainedAttachments } from "./attachment-payload-lifecycle.ts";
import { releaseDisplacedChatAttachmentPayloads } from "./attachment-payload-store.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import type { ChatAttachmentReadLifecycle } from "./components/chat-attachment-reads.ts";
import {
  type PrivateComposerDraft,
  reviewPrivateComposerDraft,
} from "./components/private-composer-recovery-dialog.tsx";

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
      composerRetainedAttachments(state.chatAttachments, state.chatGoalDraftMode),
      ...Object.values(state.chatComposerFallbackByScope).map((item) =>
        composerRetainedAttachments(item.attachments, item.goalMode),
      ),
    ],
  );
  publishStateEffects();
  await retryReload?.();
}
