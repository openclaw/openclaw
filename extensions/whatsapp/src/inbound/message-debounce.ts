import {
  createInboundDebouncer,
  type InboundDebounceCreateParams,
} from "openclaw/plugin-sdk/channel-inbound-debounce";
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

function orderDeliveries(entries: BufferedMessage[]) {
  const ownerId = entries[0]?.replayId;
  const ids = ownerId
    ? entries.find((entry) => entry.turnAdoptionLifecycle?.groupHistory?.ingressId === ownerId)
        ?.turnAdoptionLifecycle?.groupHistory?.restoredIngressIds
    : undefined;
  const order = ids ? new Map(ids.map((id, index) => [id, index])) : undefined;
  const position = (entry: BufferedMessage) =>
    order?.get(entry.turnAdoptionLifecycle?.groupHistory?.ingressId ?? "") ?? 0;
  return entries.toSorted((a, b) => {
    if (order) {
      return position(a) - position(b);
    }
    return (a.event.timestamp ?? 0) - (b.event.timestamp ?? 0) || byReceipt(a, b);
  });
}

function byReceipt(a: BufferedMessage, b: BufferedMessage) {
  return (a.receiveOrder ?? 0) - (b.receiveOrder ?? 0);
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
    {
      count: number;
      senderKey: string;
      replayId?: string;
      expected?: Set<string>;
      received?: Set<string>;
    }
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

  const senderKey = (message: WhatsAppQueuedInboundMessage): string =>
    message.admission.conversation.kind === "group"
      ? (getPrimaryIdentityId(message.platform.sender ?? null) ??
        message.platform.senderJid ??
        message.platform.senderE164 ??
        message.platform.senderName ??
        message.admission.sender.id)
      : message.admission.conversation.id;

  const splitTurns = (entries: BufferedMessage[]) => {
    if (entries.length === 1) {
      return [entries];
    }
    const turns: BufferedMessage[][] = [];
    const turn: BufferedMessage[] = [];
    for (const entry of orderDeliveries(entries)) {
      if (
        entry.event.revision &&
        entry.admission.conversation.kind === "group" &&
        !turn.some((msg) => matchesBufferedEdit(msg, entry))
      ) {
        turns.push([entry]);
        continue;
      }
      turn.push(entry);
    }
    if (turn.length) {
      turns.push(turn);
    }
    return turns;
  };

  type Flush = InboundDebounceCreateParams<BufferedMessage>["onFlush"];
  const flushTurns =
    (flushTurn: Flush): Flush =>
    (entries, createFlush) => {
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
      let admission = Promise.resolve();
      const completions = splitTurns(entries).map((turn) => {
        const flush = admission.then(() => flushTurn(turn, createFlush));
        admission = flush.then((result) => result.admission);
        return flush.then((result) => result.completion).catch(options.onError);
      });
      const completion = Promise.all(completions).then(() => {});
      activeFlushes.add(completion);
      options.onPendingWorkChanged();
      notifyWork();
      const cleanup = () => {
        activeFlushes.delete(completion);
        options.onPendingWorkChanged();
      };
      void completion.then(cleanup, cleanup);
      return { admission, completion };
    };

  const hasUnsettledReplayMembers = async (entries: readonly BufferedMessage[]) => {
    const replay = entries.find((entry) => entry.replayId);
    if (!replay) {
      return false;
    }
    const missing = new Set(
      entries.flatMap(
        (entry) => entry.turnAdoptionLifecycle?.groupHistory?.restoredIngressIds ?? [],
      ),
    );
    for (const entry of entries) {
      const id = entry.turnAdoptionLifecycle?.groupHistory?.ingressId;
      if (id) {
        missing.delete(id);
      }
    }
    if (!missing.size) {
      return false;
    }
    const backlog = await replay.turnAdoptionLifecycle?.readLaneBacklog?.({
      includeRetryBackoff: true,
    });
    return backlog?.some((row) => missing.has(row.id)) ?? false;
  };

  const debouncer = createInboundDebouncer<BufferedMessage>({
    debounceMs: options.resolveDebounceMs(),
    resolveDebounceMs: (entry, pending) =>
      !entry.replayId &&
      entry.event.revision &&
      (!pending ||
        (!isHistoryOnlyEdit(entry) && !pending.some((msg) => matchesBufferedEdit(msg, entry))))
        ? 0
        : entry.debounceMs,
    buildKey: (msg) => msg.debounceKey ?? buildKey(msg),
    shouldDebounce: (msg) => Boolean(msg.replayId) || shouldDebounce(msg),
    maxWaitMs: (entry) =>
      entry.replayId ? entry.turnAdoptionLifecycle?.deferredHeartbeatIntervalMs : undefined,
    shouldHoldFlush: hasUnsettledReplayMembers,
    onFlush: flushTurns((deliveries, createFlush) => {
      const { lifecycle, settle, abandon, cancel } = fanInChannelIngressLifecycles(
        deliveries.map((entry) => entry.turnAdoptionLifecycle),
      );
      const histories = deliveries.flatMap(
        (entry) => entry.turnAdoptionLifecycle?.groupHistory ?? [],
      );
      const history = histories.at(-1);
      const ingressIds = histories.map((member) => member.ingressId);
      return createFlush({
        lifecycle,
        dispatch: async (admissionLifecycle) => {
          try {
            if (admissionLifecycle.abortSignal.aborted) {
              await cancel();
              return;
            }
            if (await hasUnsettledReplayMembers(deliveries)) {
              await abandon();
              return;
            }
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
            const turnLifecycle: WhatsAppIngressLifecycle = {
              ...admissionLifecycle,
              onCancelled: lifecycle?.onCancelled,
              groupHistory: history
                ? {
                    ...history,
                    capture: async (sessionKey, snapshot) => {
                      await Promise.all(
                        histories
                          .slice(0, -1)
                          .map((member) => member.capture(sessionKey, snapshot, ingressIds)),
                      );
                      await history.capture(sessionKey, snapshot, ingressIds);
                    },
                    settled: async () => {
                      await Promise.all(histories.map((member) => member.settled()));
                    },
                  }
                : undefined,
            };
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
    }),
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
    let pending = pendingKeys.get(key);
    if (
      pending &&
      (pending.replayId !== replayId ||
        (!replayId && !message.event.revision && pending.senderKey !== senderKey(message)))
    ) {
      await debouncer.flushKey(key);
      pending = pendingKeys.get(key);
    }
    if (debouncer.shouldBuffer(message)) {
      message.debounceKeyTracked = true;
      const batch = pending ?? { count: 0, senderKey: senderKey(message), replayId };
      batch.count++;
      if (ids && history && replayId) {
        if (!batch.expected) {
          batch.expected = new Set<string>();
          batch.received = new Set<string>();
        }
        batch.expected.add(history.ingressId);
        for (const id of ids) {
          batch.expected.add(id);
        }
      }
      if (history) {
        batch.received?.add(history.ingressId);
      }
      pendingKeys.set(key, batch);
      options.onPendingWorkChanged();
      notifyWork();
    }
    await debouncer.enqueue(message);
    const batch = pendingKeys.get(key);
    if (batch?.expected && [...batch.expected].every((id) => batch.received?.has(id))) {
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
