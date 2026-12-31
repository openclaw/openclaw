import { readOfflineStorageScope } from "../../app/boot-record.ts";
import { registerControlUiReloadGuard } from "../../app/document-reload-guard.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { t } from "../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../i18n/locales/en-chat-composer.ts";
import type { ChatAttachment, ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { outboxOwnerKey } from "../../lib/chat/outbox-owner-registry.ts";
import { showToast } from "../../lib/toast.ts";
import { hasParkedChatQueueRows } from "./chat-queue-parked.ts";
import { preloadPrivateComposerRecovery } from "./components/private-composer-recovery-dialog.tsx";
import { loadOutboxPayloadRuntime } from "./outbox-payloads.ts";

registerChatComposerEnglish();

export const loadPrivateDraftReview = () => import("./private-draft-review.ts");

export type ChatOutboxReloadBinding = {
  gateway: ApplicationGateway;
  retainedAttachmentIds: (attachments: readonly ChatAttachment[]) => ReadonlySet<string>;
};
export type CapturedChatOutboxInput<T> = { entry: T; item: ChatQueueItem };
type CollectAttachments = (
  ids: Set<string>,
  hosts: ReadonlyMap<
    { chatQueue: ChatQueueItem[] },
    { byScope: ReadonlyMap<string, { queue: ChatQueueItem[] }> }
  >,
  live: ReadonlyMap<string, ReadonlyMap<string, { item: ChatQueueItem }>>,
  volatile: ReadonlyMap<string, { item: ChatQueueItem }>,
) => void;

export type RetainedOutboxAttachments = (collect: CollectAttachments) => ReadonlySet<string>;

export function protectChatOutboxFromReload<T extends { item: ChatQueueItem }>(options: {
  ownerKey: () => string;
  inputs: ReadonlyMap<string, T>;
  hasWaitingInput?: () => boolean;
  pending?: (id: string) => boolean;
  discard: (captured: CapturedChatOutboxInput<T>) => ChatQueueItem | null;
  retainedAttachmentIds: RetainedOutboxAttachments;
}) {
  let binding: ChatOutboxReloadBinding | undefined;
  let active: { controller: AbortController; current: () => boolean } | undefined;
  let disposed = false;
  const ownerIsCurrent = (gateway: ApplicationGateway) => {
    const host = {
      client: gateway.snapshot.client,
      connected: gateway.snapshot.phase === "connected",
      settings: gateway.connection,
    };
    return readOfflineStorageScope(host) ? outboxOwnerKey(host) === options.ownerKey() : undefined;
  };
  const changed = () => {
    const paused = hasParkedChatQueueRows(options.ownerKey());
    if (binding && (options.inputs.size || paused)) {
      void Promise.all([
        preloadPrivateComposerRecovery(),
        loadPrivateDraftReview(),
        paused ? loadOutboxPayloadRuntime() : undefined,
      ]).catch(() => undefined);
    }
    if (active && !active.current()) {
      active.controller.abort();
    }
  };
  const review = async (entry?: T) => {
    const selected = binding;
    if (disposed || active || !selected || !ownerIsCurrent(selected.gateway)) {
      return;
    }
    const { gateway } = selected;
    const { client, sessionKey, selfUser } = gateway.snapshot;
    const generation = client?.connectionGeneration;
    const connection = gateway.connection;
    const item = entry?.item;
    const controller = new AbortController();
    const current = () =>
      !disposed &&
      !controller.signal.aborted &&
      binding?.gateway === gateway &&
      gateway.snapshot.client === client &&
      gateway.connection === connection &&
      ownerIsCurrent(gateway) === true &&
      (entry && item
        ? !options.pending?.(item.id) &&
          options.inputs.get(item.id) === entry &&
          entry.item === item
        : gateway.snapshot.phase === "reload-required" &&
          gateway.snapshot.sessionKey === sessionKey &&
          gateway.snapshot.selfUser?.id === selfUser?.id &&
          gateway.snapshot.selfUser?.identity?.id === selfUser?.identity?.id &&
          client?.connectionGeneration === generation &&
          !options.hasWaitingInput?.());
    active = { controller, current };
    const stop = gateway.subscribe(changed);
    try {
      const { reviewOutboxDraft, reviewPausedOutboxDraft } = await loadPrivateDraftReview();
      if (!current()) {
        return;
      }
      if (entry && item) {
        await reviewOutboxDraft(
          selected,
          item,
          current,
          controller.signal,
          () => options.discard({ entry, item }),
          options.retainedAttachmentIds,
        );
      } else {
        await reviewPausedOutboxDraft(selected, current, controller, options.retainedAttachmentIds);
      }
    } catch {
      if (current()) {
        showToast({ severity: "error", message: t("chat.queue.memoryOnlyUnavailable") });
      }
    } finally {
      stop();
      active = undefined;
    }
  };
  const unregister = registerControlUiReloadGuard(
    () =>
      options.inputs.size === 0 &&
      !options.hasWaitingInput?.() &&
      !hasParkedChatQueueRows(options.ownerKey()),
    () => {
      const owner = binding && ownerIsCurrent(binding.gateway);
      const entry = [...options.inputs.values()].find(({ item }) => !options.pending?.(item.id));
      const paused =
        !entry &&
        binding?.gateway.snapshot.phase === "reload-required" &&
        !options.hasWaitingInput?.() &&
        hasParkedChatQueueRows(options.ownerKey());
      showToast({
        severity: "error",
        message: t(
          !entry && (!binding || owner)
            ? options.hasWaitingInput?.()
              ? "chat.queue.waitingReloadBlocked"
              : paused
                ? "chat.queue.pausedUpdateBlocked"
                : "chat.queue.pausedReloadBlocked"
            : owner
              ? "chat.queue.memoryOnlyReloadBlocked"
              : owner === false
                ? "chat.queue.memoryOnlySwitchBack"
                : "chat.queue.memoryOnlyReconnect",
        ),
        ...(owner && (entry || paused)
          ? {
              actionPrimary: true,
              actionLabel: t("chat.queue.memoryOnlyReview"),
              onAction: () => void review(entry),
            }
          : {}),
      });
    },
  );
  return {
    changed,
    bind(next: ChatOutboxReloadBinding | undefined) {
      if (disposed || !next) {
        return;
      }
      binding = next;
      changed();
    },
    dispose() {
      disposed = true;
      unregister();
      active?.controller.abort();
    },
  };
}
