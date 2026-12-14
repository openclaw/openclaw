import {
  createInboundDebouncer,
  type InboundDebounceCreateParams,
} from "openclaw/plugin-sdk/channel-inbound-debounce";
import { fanInChannelIngressLifecycles } from "openclaw/plugin-sdk/channel-ingress-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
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
  receivedAt: number;
};

type ReplayReceipt = Pick<BufferedMessage, "receivedAt" | "receiveOrder">;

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

function byReceipt(a: ReplayReceipt, b: ReplayReceipt) {
  return (a.receiveOrder ?? 0) - (b.receiveOrder ?? 0);
}

function byReplayReceipt(a: ReplayReceipt, b: ReplayReceipt) {
  return a.receivedAt - b.receivedAt || byReceipt(a, b);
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
      expected?: Set<string>;
      received?: Set<string>;
      backlog?: (ReplayReceipt & { id: string })[];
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

  const senderKey = (message: WhatsAppQueuedInboundMessage): string =>
    message.admission.conversation.kind === "group"
      ? (getPrimaryIdentityId(message.platform.sender ?? null) ??
        message.platform.senderJid ??
        message.platform.senderE164 ??
        message.platform.senderName ??
        message.admission.sender.id)
      : message.admission.conversation.id;

  const groupReplayTurns = (entries: BufferedMessage[]) => {
    const groups = new Map<string | BufferedMessage, BufferedMessage[]>();
    let live: BufferedMessage | undefined;
    for (const entry of entries.toSorted(byReplayReceipt)) {
      if (entry.replayId) {
        live = undefined;
      } else if (
        !live ||
        entry.debounceMs <= 0 ||
        !shouldDebounce(entry) ||
        (!entry.event.isEdit && senderKey(live) !== senderKey(entry))
      ) {
        live = entry;
      }
      const key = entry.replayId ?? live!;
      const group = groups.get(key) ?? [];
      group.push(entry);
      groups.set(key, group);
      if (entry.debounceMs <= 0 || !shouldDebounce(entry)) {
        live = undefined;
      }
    }
    return groups.values();
  };

  const splitTurns = (entries: BufferedMessage[]) => {
    if (entries.length === 1) {
      return [entries];
    }
    const groups = entries[0]?.replayId ? groupReplayTurns(entries) : [entries];
    const turns: BufferedMessage[][] = [];
    for (const group of groups) {
      const turn: BufferedMessage[] = [];
      for (const entry of orderDeliveries(group)) {
        if (entry.event.isEdit) {
          const original = turn.find((msg) => matchesBufferedEdit(msg, entry));
          if (!original || entry.admission.ingress.admission !== "dispatch") {
            turns.push([entry]);
            continue;
          }
          original.payload = entry.payload;
          original.quote = entry.quote;
          original.group = {
            ...original.group,
            mentions: entry.group?.mentions,
            mentionText: isHistoryOnlyEdit(entry)
              ? ""
              : (entry.payload.commandBody ?? entry.payload.body),
          };
        }
        turn.push(entry);
      }
      if (turn.length) {
        turns.push(turn);
      }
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

  const debouncer = createInboundDebouncer<BufferedMessage>({
    debounceMs: options.resolveDebounceMs(),
    resolveDebounceMs: (entry, pending) =>
      pending?.find((message) => message.replayId)?.debounceMs ??
      (!entry.replayId &&
      entry.event.isEdit &&
      (!pending ||
        (!isHistoryOnlyEdit(entry) && !pending.some((msg) => matchesBufferedEdit(msg, entry))))
        ? 0
        : entry.debounceMs),
    buildKey: (msg) => msg.debounceKey ?? buildKey(msg),
    shouldDebounce: (msg) =>
      Boolean(msg.replayId || pendingKeys.get(buildKey(msg))?.expected) || shouldDebounce(msg),
    maxWaitMs: (entry) =>
      entry.replayId ? entry.turnAdoptionLifecycle?.deferredHeartbeatIntervalMs : undefined,
    shouldHoldFlush: async (entries) => {
      const replay = entries.find((entry) => entry.replayId);
      if (!replay?.debounceKey) {
        return false;
      }
      const expected = pendingKeys.get(replay.debounceKey)?.expected;
      const backlog = await replay.turnAdoptionLifecycle?.readLaneBacklog?.();
      return backlog?.some((row) => expected?.has(row.id)) ?? false;
    },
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
            const orderedEntries =
              deliveries.length === 1
                ? deliveries
                : deliveries.filter((entry) => {
                    if (!entry.event.isEdit || !entry.event.id) {
                      return true;
                    }
                    cacheInboundMessageEdit(
                      entry.admission.accountId,
                      entry.platform.chatJid,
                      entry.event.id,
                      {
                        body: entry.payload.body,
                        participant: entry.platform.senderJid,
                      },
                    );
                    return false;
                  });
            const last = orderedEntries.at(-1)!;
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
      receivedAt: history?.receivedAt ?? 0,
      debounceMs: replayId ? (history?.replayPollMs ?? 0) : options.resolveDebounceMs(),
    };
    const key = buildKey(message);
    message.debounceKey = key;
    let pending = pendingKeys.get(key);
    if (
      pending &&
      !pending.expected &&
      (replayId || (!message.event.isEdit && pending.senderKey !== senderKey(message)))
    ) {
      await debouncer.flushKey(key);
      pending = pendingKeys.get(key);
    }
    if (debouncer.shouldBuffer(message)) {
      message.debounceKeyTracked = true;
      const batch = pending ?? { count: 0, senderKey: senderKey(message) };
      batch.count++;
      if (ids && history && replayId) {
        if (!batch.expected) {
          batch.expected = new Set<string>();
          batch.received = new Set<string>();
          const backlog = await input.turnAdoptionLifecycle?.readLaneBacklog?.();
          batch.backlog = (backlog ?? [])
            .map(({ id, receivedAt, payload }) => ({
              id,
              receivedAt,
              receiveOrder:
                isRecord(payload) && typeof payload.receiveOrder === "number"
                  ? payload.receiveOrder
                  : undefined,
            }))
            .toSorted((a, b) => byReplayReceipt(b, a));
        }
        batch.expected.add(history.ingressId);
        for (const id of ids) {
          batch.expected.add(id);
        }
      }
      while (batch.backlog?.length && byReplayReceipt(batch.backlog.at(-1)!, message) < 0) {
        batch.expected?.add(batch.backlog.pop()!.id);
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
