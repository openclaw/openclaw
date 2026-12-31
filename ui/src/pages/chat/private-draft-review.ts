import { createGatewayControlUiReloadOptions } from "../../app/gateway-control-ui-reload.ts";
import { retryStaleChunkReloadWhenReachable } from "../../app/stale-chunk-reload.ts";
import { t } from "../../i18n/index.ts";
import { registerChatPrivateDraftReviewEnglish } from "../../i18n/locales/en-chat-private-draft-review.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { hasValidQueuedRoutingSessionKey } from "../../lib/chat/outbox-store-codec.ts";
import { listStoredChatOutboxesResult } from "../../lib/chat/outbox-store-projection.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import { subscribeStoredChatOutboxChanges } from "../../lib/chat/outbox-store.ts";
import { showToast } from "../../lib/toast.ts";
import {
  cloneChatAttachmentsForIndependentOwner,
  releaseChatAttachmentPayloads,
  releaseDisplacedChatAttachmentPayloads,
} from "./attachment-payload-store.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import type {
  ChatOutboxReloadBinding,
  RetainedOutboxAttachments,
} from "./chat-outbox-reload-recovery.ts";
import { readParkedChatQueueRows } from "./chat-queue-parked.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import type { ChatAttachmentReadLifecycle } from "./components/chat-attachment-reads.ts";
import {
  type PrivateComposerDraft,
  reviewPrivateComposerDraft,
} from "./components/private-composer-recovery-dialog.tsx";
import {
  updateStoredChatComposerQueueItems,
  verifyStoredChatQueueItem,
} from "./composer-queue-persistence.ts";
import { prepareOutboxPayload } from "./outbox-payloads.ts";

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

const collectRetainedOutboxAttachments: Parameters<RetainedOutboxAttachments>[0] = (
  ids,
  hosts,
  live,
  volatile,
) => {
  const include = (item: ChatQueueItem) => {
    for (const attachment of item.attachments ?? []) {
      ids.add(attachment.id);
    }
  };
  for (const [host, state] of hosts) {
    host.chatQueue.forEach(include);
    for (const { queue } of state.byScope.values()) {
      queue.forEach(include);
    }
  }
  for (const entries of live.values()) {
    for (const { item } of entries.values()) {
      include(item);
    }
  }
  for (const { item } of volatile.values()) {
    include(item);
  }
};

export async function reviewOutboxDraft(
  binding: ChatOutboxReloadBinding,
  item: ChatQueueItem,
  isCurrent: () => boolean,
  signal: AbortSignal,
  discard: () => ChatQueueItem | null,
  retainedIds: RetainedOutboxAttachments,
  paused?: StoredChatOutboxScope,
) {
  const reload = createGatewayControlUiReloadOptions(binding.gateway);
  const confirmed = await reviewPrivateComposerDraft({
    text: item.text,
    attachments: item.attachments ?? [],
    hasGoal: Boolean(paused && item.intent),
    pendingReads: 0,
    labels: {
      title: t(paused ? "chat.queue.pausedTitle" : "chat.queue.memoryOnlyTitle"),
      description: paused
        ? t("chat.queue.pausedDescription", {
            conversation: paused.agentId
              ? `${paused.sessionKey} (${paused.agentId})`
              : paused.sessionKey,
          })
        : t("chat.queue.memoryOnlyDescription"),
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
    showToast({
      severity: "error",
      message: t(paused ? "chat.queue.discardFailed" : "chat.queue.memoryOnlyChanged"),
    });
    return;
  }
  releaseReviewedAttachments(binding, removed, retainedIds);
  await retryStaleChunkReloadWhenReachable({ timeoutMs: 0, ...reload });
}

function releaseReviewedAttachments(
  binding: ChatOutboxReloadBinding,
  removed: ChatQueueItem,
  retainedIds: RetainedOutboxAttachments,
) {
  const attachments = removed.attachments ?? [];
  const retained = new Set([
    ...retainedIds(collectRetainedOutboxAttachments),
    ...binding.retainedAttachmentIds(attachments),
  ]);
  releaseChatAttachmentPayloads(attachments.filter((attachment) => !retained.has(attachment.id)));
}

const unverifiedDiscards = new WeakMap<
  ReturnType<typeof chatOutboxOwner>,
  { scope: StoredChatOutboxScope; item: ChatQueueItem }
>();

export async function reviewPausedOutboxDraft(
  binding: ChatOutboxReloadBinding,
  current: () => boolean,
  controller: AbortController,
  retainedIds: RetainedOutboxAttachments,
) {
  const { gateway } = binding;
  const host = { client: gateway.snapshot.client, connected: false, settings: gateway.connection };
  const owner = chatOutboxOwner(host);
  const pending = unverifiedDiscards.get(owner);
  if (pending) {
    const { scope, item } = pending;
    const result = verifyStoredChatQueueItem(host, scope, item);
    if (result === "unverified") {
      showToast({ severity: "error", message: t("chat.queue.discardFailed") });
      return;
    }
    unverifiedDiscards.delete(owner);
    if (result === "missing") {
      const reload = createGatewayControlUiReloadOptions(gateway);
      owner.finishPausedDiscard(host, scope, item);
      releaseReviewedAttachments(binding, item, retainedIds);
      await retryStaleChunkReloadWhenReachable({ timeoutMs: 0, ...reload });
      return;
    }
  }
  const result = listStoredChatOutboxesResult(host);
  if (result.status !== "ready") {
    showToast({ severity: "error", message: t("chat.queue.memoryOnlyUnavailable") });
    return;
  }
  for (const scope of result.outboxes) {
    const parked = () => readParkedChatQueueRows(owner.ownerGatewayKey, scope);
    const item = scope.queue.find(
      (row) =>
        parked()?.has(row.id) &&
        !row.sendAttempts &&
        row.sendRequestStartedAtMs === undefined &&
        !row.pendingRunId &&
        hasValidQueuedRoutingSessionKey(row, scope) &&
        owner.canReviewPaused(scope, row),
    );
    if (!item) {
      continue;
    }
    const verifyCurrent = () =>
      current() &&
      parked()?.has(item.id) === true &&
      owner.canReviewPaused(scope, item) &&
      verifyStoredChatQueueItem(host, scope, item);
    const isCurrent = () => verifyCurrent() === "admitted";
    const verification = verifyCurrent();
    if (verification !== "admitted") {
      showToast({
        severity: "error",
        message: t(
          verification === "unverified"
            ? "chat.queue.memoryOnlyUnavailable"
            : "chat.queue.memoryOnlyChanged",
        ),
      });
      return;
    }
    let attachments = item.attachments ?? [];
    if (item.attachmentPayload) {
      const payload = await prepareOutboxPayload(host, item, "handoff");
      if (!isCurrent()) {
        return;
      }
      if (payload.status !== "ready" || !payload.update.attachments?.length) {
        showToast({ severity: "error", message: t("chat.queue.memoryOnlyUnavailable") });
        return;
      }
      attachments = payload.update.attachments;
    } else if (item.attachmentStorageError || attachments.some((file) => !file.dataUrl)) {
      showToast({ severity: "error", message: t("chat.queue.memoryOnlyUnavailable") });
      return;
    }
    const copies = cloneChatAttachmentsForIndependentOwner(attachments);
    const stop = subscribeStoredChatOutboxChanges(() => {
      if (!isCurrent()) {
        controller.abort();
      }
    });
    try {
      await reviewOutboxDraft(
        binding,
        { ...item, attachments: copies },
        isCurrent,
        controller.signal,
        () => {
          stop();
          const outcome = updateStoredChatComposerQueueItems(
            host,
            scope.sessionKey,
            [{ expected: item, next: null }],
            scope.agentId,
            true,
          );
          if (outcome !== "committed") {
            if (outcome === "unverified") {
              const { sessionKey, agentId } = scope;
              unverifiedDiscards.set(owner, { scope: { sessionKey, agentId }, item });
            }
            return null;
          }
          owner.finishPausedDiscard(host, scope, item);
          return item;
        },
        retainedIds,
        scope,
      );
    } finally {
      stop();
      releaseChatAttachmentPayloads(copies);
    }
    return;
  }
  showToast({ severity: "error", message: t("chat.queue.memoryOnlyChanged") });
}
