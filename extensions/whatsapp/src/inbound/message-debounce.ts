import { createInboundDebouncer } from "openclaw/plugin-sdk/channel-inbound-debounce";
import { fanInChannelIngressLifecycles } from "openclaw/plugin-sdk/channel-ingress-runtime";
import { getPrimaryIdentityId, identitiesOverlap } from "../identity.js";
import { cacheInboundMessageEdit } from "../quoted-message.js";
import type { WhatsAppIngressLifecycle, WhatsAppReadReceiptTarget } from "./durable-receive.js";
import { attachWhatsAppIngressLifecycle } from "./ingress-lifecycle.js";
import { groupText, type AdmittedWebInboundCallbackMessage } from "./types.js";

export type WhatsAppQueuedInboundMessage = AdmittedWebInboundCallbackMessage & {
  debounceKey?: string;
  debounceKeyTracked?: boolean;
  turnAdoptionLifecycle?: WhatsAppIngressLifecycle;
  readReceipt?: WhatsAppReadReceiptTarget;
  receiveOrder?: number;
};

export function createWhatsAppInboundMessageDebouncer(options: {
  resolveDebounceMs: () => number;
  onMessage: (msg: AdmittedWebInboundCallbackMessage) => Promise<void>;
  shouldDebounce?: (msg: AdmittedWebInboundCallbackMessage) => boolean;
  markRead: (target: WhatsAppReadReceiptTarget | undefined) => Promise<void>;
  onPendingWorkChanged: () => void;
  onError: (error: unknown) => void;
}) {
  const pendingKeys = new Map<string, { count: number; senderKey: string }>();
  const activeFlushes = new Set<Promise<void>>();
  // Close waits wake as soon as a queued key becomes flushable, avoiding
  // timer polling and preserving fake-timer shutdown behavior.
  const workWaiters = new Set<() => void>();
  const notifyWork = () => {
    const waiters = [...workWaiters];
    workWaiters.clear();
    for (const resolve of waiters) {
      resolve();
    }
  };
  const buildKey = (msg: WhatsAppQueuedInboundMessage): string => {
    const admission = msg.admission;
    return `${admission.accountId}:${admission.conversation.id}`;
  };
  const isHistoryOnlyEdit = (msg: AdmittedWebInboundCallbackMessage): boolean =>
    Boolean(msg.event.revision) && msg.wasMentioned === false;
  const matchesBufferedEdit = (
    original: WhatsAppQueuedInboundMessage,
    edit: WhatsAppQueuedInboundMessage,
  ): boolean =>
    !original.event.revision &&
    Boolean(edit.event.id) &&
    original.event.id === edit.event.id &&
    identitiesOverlap(original.platform.sender, edit.platform.sender);
  const shouldDebounce = (msg: AdmittedWebInboundCallbackMessage): boolean =>
    Boolean(msg.event.revision) || (options.shouldDebounce?.(msg) ?? true);

  const applyBufferedEdits = async (entries: WhatsAppQueuedInboundMessage[]) => {
    const messages: WhatsAppQueuedInboundMessage[] = [];
    for (const entry of entries) {
      if (!entry.event.revision) {
        messages.push(entry);
        continue;
      }
      const id = entry.event.id;
      const index = messages.findIndex((msg) => matchesBufferedEdit(msg, entry));
      const original = messages[index];
      if (original && id && entry.admission.ingress.admission === "dispatch") {
        if (entry.event.revision === "revoke") {
          messages.splice(index, 1);
          cacheInboundMessageEdit(
            original.admission.accountId,
            original.platform.chatJid,
            id,
            null,
          );
          continue;
        }
        original.payload = entry.payload;
        original.quote = entry.quote;
        if (original.admission.conversation.kind === "group") {
          original.group = {
            ...original.group,
            mentions: entry.group?.mentions,
            mentionText: isHistoryOnlyEdit(entry)
              ? ""
              : (entry.payload.commandBody ?? entry.payload.body),
          };
        }
        cacheInboundMessageEdit(original.admission.accountId, original.platform.chatJid, id, {
          body: entry.payload.body,
          participant: entry.platform.senderJid,
        });
      } else if (entry.admission.conversation.kind === "group") {
        await options.onMessage(entry);
      }
    }
    return messages;
  };

  const debouncer = createInboundDebouncer<WhatsAppQueuedInboundMessage & { debounceMs: number }>({
    debounceMs: options.resolveDebounceMs(),
    resolveDebounceMs: (entry, pending) =>
      entry.event.revision &&
      (!pending ||
        (!isHistoryOnlyEdit(entry) && !pending.some((msg) => matchesBufferedEdit(msg, entry))))
        ? 0
        : entry.debounceMs,
    buildKey: (msg) => msg.debounceKey ?? buildKey(msg),
    shouldDebounce,
    onFlush: (entries, createFlush) => {
      for (const entry of entries) {
        if (!entry.debounceKey || entry.debounceKeyTracked !== true) {
          continue;
        }
        const pending = pendingKeys.get(entry.debounceKey);
        if (pending && pending.count > 1) {
          pending.count -= 1;
        } else {
          pendingKeys.delete(entry.debounceKey);
        }
      }
      const deliveries = entries.toSorted((a, b) => {
        const timestampDiff = (a.event.timestamp ?? 0) - (b.event.timestamp ?? 0);
        return timestampDiff !== 0 ? timestampDiff : (a.receiveOrder ?? 0) - (b.receiveOrder ?? 0);
      });
      const { lifecycle, settle, abandon } = fanInChannelIngressLifecycles(
        deliveries.map((entry) => entry.turnAdoptionLifecycle),
      );
      const flush = createFlush({
        lifecycle,
        dispatch: async (admissionLifecycle) => {
          try {
            const orderedEntries =
              deliveries.some((entry) => entry.event.revision) &&
              (deliveries.length > 1 || deliveries[0]?.admission.conversation.kind === "direct")
                ? await applyBufferedEdits(deliveries)
                : deliveries;
            const last = orderedEntries.at(-1);
            if (!last) {
              await settle();
              await Promise.all(deliveries.map((entry) => options.markRead(entry.readReceipt)));
              return;
            }
            let message: WhatsAppQueuedInboundMessage = last;
            if (orderedEntries.length > 1) {
              const mentioned = new Set<string>();
              for (const entry of orderedEntries) {
                for (const jid of entry.group?.mentions?.jids ?? []) {
                  mentioned.add(jid);
                }
              }
              const combinedMentions =
                mentioned.size > 0
                  ? { ...last.group?.mentions, jids: Array.from(mentioned) }
                  : last.group?.mentions;
              const earlierContext = orderedEntries
                .slice(0, -1)
                .flatMap(
                  ({ payload }) =>
                    payload.channelStructuredContext?.filter(
                      (context) =>
                        context.type === "contact" ||
                        context.type === "contacts" ||
                        context.type === "external_ad_reply",
                    ) ?? [],
                );
              message = {
                ...last,
                turnAdoptionLifecycle: admissionLifecycle,
                payload: {
                  ...last.payload,
                  channelStructuredContext: earlierContext.length
                    ? [...earlierContext, ...(last.payload.channelStructuredContext ?? [])]
                    : last.payload.channelStructuredContext,
                  body: orderedEntries
                    .map((entry) => entry.payload.body)
                    .filter(Boolean)
                    .join("\n"),
                  commandBody: orderedEntries
                    .map((entry) => entry.payload.commandBody ?? entry.payload.body)
                    .filter(Boolean)
                    .join("\n"),
                },
                group:
                  last.admission.conversation.kind === "group"
                    ? {
                        ...last.group,
                        mentions: combinedMentions,
                        mentionText: orderedEntries
                          .map(
                            (entry) =>
                              entry.group?.mentionText ??
                              entry.payload.commandBody ??
                              entry.payload.body,
                          )
                          .filter(Boolean)
                          .join("\n"),
                        batchedMessages: orderedEntries.map(({ event, payload }) => {
                          const { body, structuredContext } = groupText(payload);
                          return {
                            id: event.id,
                            timestamp: event.timestamp,
                            body,
                            structuredContext,
                          };
                        }),
                      }
                    : last.group,
                event: { ...last.event, isBatched: true },
              };
            }
            await options.onMessage(attachWhatsAppIngressLifecycle(message, admissionLifecycle));
            await settle();
            await Promise.all(deliveries.map((entry) => options.markRead(entry.readReceipt)));
          } catch (error) {
            await abandon();
            throw error;
          }
        },
      });
      activeFlushes.add(flush.completion);
      options.onPendingWorkChanged();
      notifyWork();
      const cleanup = () => {
        activeFlushes.delete(flush.completion);
        options.onPendingWorkChanged();
      };
      void flush.completion.then(cleanup, cleanup);
      return flush;
    },
    onError: options.onError,
  });

  const enqueue = async (input: WhatsAppQueuedInboundMessage) => {
    // Use one timing fact for both queue admission and shutdown tracking.
    const message = { ...input, debounceMs: options.resolveDebounceMs() };
    const key = buildKey(message);
    message.debounceKey = key;
    const admission = message.admission;
    const sender = message.platform.sender;
    const senderKey =
      admission.conversation.kind === "group"
        ? (getPrimaryIdentityId(sender ?? null) ??
          message.platform.senderJid ??
          message.platform.senderE164 ??
          message.platform.senderName ??
          admission.sender.id)
        : admission.conversation.id;
    const pending = pendingKeys.get(key);
    const batchSender = pending && message.event.revision ? pending.senderKey : senderKey;
    // One conversation lane orders dispatch; sender changes end the current
    // batch so payloads and attribution never combine across participants.
    if (pending && pending.senderKey !== batchSender) {
      await debouncer.flushKey(key);
    }
    if (message.debounceMs > 0 && debouncer.shouldBuffer(message)) {
      message.debounceKeyTracked = true;
      pendingKeys.set(key, {
        count: (pendingKeys.get(key)?.count ?? 0) + 1,
        senderKey: batchSender,
      });
      options.onPendingWorkChanged();
      notifyWork();
    }
    await debouncer.enqueue(message);
  };
  const hasPendingWork = () => pendingKeys.size > 0 || activeFlushes.size > 0;
  const pendingWorkCount = () => pendingKeys.size + activeFlushes.size;
  const waitForWorkOrIdle = (handlers: ReadonlyArray<Promise<void>>, handlersIdle: boolean) => {
    if (hasPendingWork() || handlersIdle) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const finish = () => {
        workWaiters.delete(finish);
        resolve();
      };
      workWaiters.add(finish);
      void Promise.allSettled(handlers).then(finish);
    });
  };
  const drain = async () => {
    while (hasPendingWork()) {
      const keys = Array.from(pendingKeys.keys());
      if (keys.length > 0) {
        await Promise.all(keys.map((key) => debouncer.flushKey(key)));
      }
      await debouncer.drain();
      await Promise.resolve();
    }
  };

  return {
    enqueue,
    drain,
    hasPendingWork,
    pendingWorkCount,
    waitForWorkOrIdle,
  } as const;
}
