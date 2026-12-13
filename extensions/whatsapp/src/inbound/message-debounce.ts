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

type BufferedMessage = WhatsAppQueuedInboundMessage & {
  debounceMs: number;
  replayId?: string;
};

function replayMembers(entries: readonly BufferedMessage[]) {
  const ownerId = entries[0]?.replayId;
  return ownerId
    ? entries.find((entry) => entry.turnAdoptionLifecycle?.groupHistory?.ingressId === ownerId)
        ?.turnAdoptionLifecycle?.groupHistory?.restoredIngressIds
    : undefined;
}

export function createWhatsAppInboundMessageDebouncer(options: {
  resolveDebounceMs: () => number;
  onMessage: (msg: AdmittedWebInboundCallbackMessage) => Promise<void>;
  shouldDebounce?: (msg: AdmittedWebInboundCallbackMessage) => boolean;
  markRead: (target: WhatsAppReadReceiptTarget | undefined) => Promise<void>;
  onPendingWorkChanged: () => void;
  onError: (error: unknown) => void;
}) {
  const pendingKeys = new Map<
    string,
    { count: number; senderKey: string; replayId?: string; expected?: number }
  >();
  const activeFlushes = new Set<Promise<void>>();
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
    msg.event.isEdit === true && msg.wasMentioned === false;
  const matchesBufferedEdit = (
    original: WhatsAppQueuedInboundMessage,
    edit: WhatsAppQueuedInboundMessage,
  ): boolean =>
    original.event.isEdit !== true &&
    Boolean(edit.event.id) &&
    original.event.id === edit.event.id &&
    identitiesOverlap(original.platform.sender, edit.platform.sender);
  const shouldDebounce = (msg: AdmittedWebInboundCallbackMessage): boolean =>
    msg.event.isEdit === true || (options.shouldDebounce?.(msg) ?? true);

  const applyBufferedEdits = async (entries: WhatsAppQueuedInboundMessage[]) => {
    const messages: WhatsAppQueuedInboundMessage[] = [];
    for (const entry of entries) {
      if (!entry.event.isEdit) {
        messages.push(entry);
        continue;
      }
      const id = entry.event.id;
      const original = messages.find((msg) => matchesBufferedEdit(msg, entry));
      if (original && id && entry.admission.ingress.admission === "dispatch") {
        original.payload = entry.payload;
        original.quote = entry.quote;
        original.group = {
          ...original.group,
          mentions: entry.group?.mentions,
          mentionText: isHistoryOnlyEdit(entry)
            ? ""
            : (entry.payload.commandBody ?? entry.payload.body),
        };
        cacheInboundMessageEdit(entry.admission.accountId, entry.platform.chatJid, id, {
          body: entry.payload.body,
          participant: entry.platform.senderJid,
        });
      } else {
        await options.onMessage(entry);
      }
    }
    return messages;
  };

  const debouncer = createInboundDebouncer<BufferedMessage>({
    debounceMs: options.resolveDebounceMs(),
    resolveDebounceMs: (entry, pending) =>
      !entry.replayId &&
      entry.event.isEdit &&
      (!pending ||
        (!isHistoryOnlyEdit(entry) && !pending.some((msg) => matchesBufferedEdit(msg, entry))))
        ? 0
        : entry.debounceMs,
    buildKey: (msg) => msg.debounceKey ?? buildKey(msg),
    shouldDebounce: (msg) => Boolean(msg.replayId) || shouldDebounce(msg),
    maxWaitMs: (entry) =>
      entry.replayId ? entry.turnAdoptionLifecycle?.deferredHeartbeatIntervalMs : undefined,
    shouldHoldFlush: async (entries) => {
      const last = entries.at(-1);
      if (!last?.replayId) {
        return false;
      }
      const ids = replayMembers(entries) ?? [last.replayId];
      const backlog = await last.turnAdoptionLifecycle?.readLaneBacklog?.();
      return backlog?.some((row) => ids.includes(row.id)) ?? false;
    },
    onFlush: (entries, createFlush) => {
      const ids = replayMembers(entries);
      const order = ids ? new Map(ids.map((id, index) => [id, index])) : undefined;
      const position = (entry: BufferedMessage) =>
        order?.get(entry.turnAdoptionLifecycle?.groupHistory?.ingressId ?? "") ?? 0;
      const deliveries = entries.toSorted((a, b) => {
        if (order) {
          return position(a) - position(b);
        }
        const timestampDiff = (a.event.timestamp ?? 0) - (b.event.timestamp ?? 0);
        return timestampDiff !== 0 ? timestampDiff : (a.receiveOrder ?? 0) - (b.receiveOrder ?? 0);
      });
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
      const { lifecycle, settle, abandon, cancel } = fanInChannelIngressLifecycles(
        deliveries.map((entry) => entry.turnAdoptionLifecycle),
      );
      const histories = deliveries.flatMap(
        (entry) => entry.turnAdoptionLifecycle?.groupHistory ?? [],
      );
      const history = histories.at(-1);
      const ingressIds = histories.map((member) => member.ingressId);
      const flush = createFlush({
        lifecycle,
        dispatch: async (admissionLifecycle) => {
          try {
            if (admissionLifecycle.abortSignal.aborted) {
              await cancel();
              return;
            }
            const orderedEntries =
              deliveries.length > 1 && deliveries.some((entry) => entry.event.isEdit)
                ? await applyBufferedEdits(deliveries)
                : deliveries;
            const last = orderedEntries.at(-1);
            if (!last) {
              return;
            }
            const turnLifecycle: WhatsAppIngressLifecycle | undefined = admissionLifecycle
              ? {
                  ...admissionLifecycle,
                  onCancelled: lifecycle?.onCancelled,
                  groupHistory: history
                    ? {
                        ...history,
                        capture: async (sessionKey, snapshot) => {
                          await Promise.all(
                            histories.map((member) =>
                              member.capture(sessionKey, snapshot, ingressIds),
                            ),
                          );
                        },
                        settled: async () => {
                          await Promise.all(histories.map((member) => member.settled()));
                        },
                      }
                    : undefined,
                }
              : undefined;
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
                turnAdoptionLifecycle: turnLifecycle,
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
            await options.onMessage(attachWhatsAppIngressLifecycle(message, turnLifecycle));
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
    const history = input.turnAdoptionLifecycle?.groupHistory;
    const ids = history?.restoredIngressIds;
    const replayId = ids?.at(-1);
    const message: BufferedMessage = {
      ...input,
      replayId,
      debounceMs: replayId ? (history?.replayPollMs ?? 0) : options.resolveDebounceMs(),
    };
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
    let pending = pendingKeys.get(key);
    const batchSender =
      pending && message.event.isEdit && pending.replayId === replayId
        ? pending.senderKey
        : senderKey;
    if (pending && (pending.senderKey !== batchSender || pending.replayId !== replayId)) {
      await debouncer.flushKey(key);
      pending = pendingKeys.get(key);
    }
    if (message.debounceMs > 0 && debouncer.shouldBuffer(message)) {
      message.debounceKeyTracked = true;
      pendingKeys.set(key, {
        count: (pending?.count ?? 0) + 1,
        senderKey: batchSender,
        replayId,
        expected: replayId === history?.ingressId ? ids?.length : pending?.expected,
      });
      options.onPendingWorkChanged();
      notifyWork();
    }
    await debouncer.enqueue(message);
    const batch = pendingKeys.get(key);
    if (replayId && batch && batch.count === batch.expected) {
      await debouncer.flushKey(key);
    }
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
