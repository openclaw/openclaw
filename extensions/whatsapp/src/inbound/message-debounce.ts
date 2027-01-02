import {
  createInboundDebouncer,
  type InboundDebounceCreateParams,
} from "openclaw/plugin-sdk/channel-inbound-debounce";
import { fanInChannelIngressLifecycles } from "openclaw/plugin-sdk/channel-ingress-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { getIdentityAliasIds, getPrimaryIdentityId, identitiesOverlap } from "../identity.js";
import { cacheInboundMessageEdit, lookupInboundMessageMetaForTarget } from "../quoted-message.js";
import { getWhatsAppChannelRuntime } from "../runtime.js";
import { toWhatsappJid } from "../targets-runtime.js";
import type { WhatsAppIngressLifecycle, WhatsAppReadReceiptTarget } from "./durable-receive.js";
import { extractMediaKind, extractMediaLink, projectWhatsAppInboundMessage } from "./extract.js";
import { attachWhatsAppIngressLifecycle } from "./ingress-lifecycle.js";
import {
  groupText,
  inboundMedia,
  type AdmittedWebInboundCallbackMessage,
  type WhatsAppGroupText,
} from "./types.js";

export type WhatsAppQueuedInboundMessage = AdmittedWebInboundCallbackMessage & {
  album?: { id: string; index?: number; header: boolean };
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

function byReceipt(a: BufferedMessage, b: BufferedMessage) {
  return (a.receiveOrder ?? 0) - (b.receiveOrder ?? 0);
}

export function createWhatsAppInboundMessageDebouncer(options: {
  resolveDebounceMs: () => number | undefined;
  resolveConfig?: () => OpenClawConfig;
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
      forwarded: boolean;
      replayId?: string;
      members?: Set<string>;
      albumMembers?: Map<string, BufferedMessage>;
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
  const shouldBypassAlbum = async (msg: WhatsAppQueuedInboundMessage): Promise<boolean> => {
    const text = msg.payload.commandBody ?? msg.payload.body;
    if (msg.forwarded || !text.includes("/")) {
      return false;
    }
    const cfg = options.resolveConfig?.() ?? {};
    return Boolean(
      await getWhatsAppChannelRuntime().commands.hasExecutableCommand?.(text, cfg, {
        channel: "whatsapp",
        ...(msg.admission.conversation.kind === "group" && {
          agentId: resolveAgentRoute({
            cfg,
            channel: "whatsapp",
            accountId: msg.admission.accountId,
            peer: msg.admission.conversation,
          }).agentId,
          groupContext: {
            Provider: "whatsapp",
            ChatType: "group",
            To: msg.platform.recipientJid,
          },
        }),
      }),
    );
  };

  const applyBufferedEdits = async (entries: BufferedMessage[]) => {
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
        original.payload = original.album
          ? {
              ...original.payload,
              body: entry.payload.body,
              commandBody: entry.payload.commandBody,
            }
          : entry.payload;
        original.quote = entry.quote ?? (original.album ? original.quote : undefined);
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
      } else if (!entry.replayId && entry.admission.conversation.kind === "group") {
        await options.onMessage(entry);
      }
    }
    return messages;
  };

  // Messages with different sender id sets never share a batch, so each keeps its own tool policy.
  const senderKey = (message: WhatsAppQueuedInboundMessage): string =>
    [
      message.admission.conversation.kind === "group"
        ? (getPrimaryIdentityId(message.platform.sender ?? null) ??
          message.platform.senderJid ??
          message.platform.senderE164 ??
          message.platform.senderName ??
          message.admission.sender.id)
        : message.admission.conversation.id,
      ...(getIdentityAliasIds(message.platform.sender ?? null) ?? []),
    ].join(",");

  const splitTurns = (entries: BufferedMessage[]) => {
    const turns: BufferedMessage[][] = [];
    const turn: BufferedMessage[] = [];
    const ordered = entries.toSorted(
      (a, b) => (a.event.timestamp ?? 0) - (b.event.timestamp ?? 0) || byReceipt(a, b),
    );
    for (const entry of ordered) {
      if (
        entry.event.revision &&
        !entry.replayId &&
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
      const turns = entries.length > 1 ? splitTurns(entries) : undefined;
      let { admission, completion } = flushTurn(turns?.[0] ?? entries, createFlush);
      if (turns) {
        for (let i = 1; i < turns.length; i++) {
          const next = admission.then(() => flushTurn(turns[i]!, createFlush));
          admission = next.then((flush) => flush.admission);
          completion = Promise.all([
            completion.catch(options.onError),
            next.then((flush) => flush.completion),
          ]).then(() => {});
        }
      }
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

  const shouldHoldFlush = async (entries: readonly BufferedMessage[]) => {
    const first = entries[0];
    const albumId = first?.album?.id;
    if (!first || !albumId || first.replayId) {
      return hasUnsettledReplayMembers(entries);
    }
    const backlog = await first.turnAdoptionLifecycle?.readLaneBacklog?.();
    return (
      backlog?.some(({ payload }) => {
        const message = asOptionalRecord(
          asOptionalRecord(asOptionalRecord(payload)?.message)?.message,
        );
        if (!message) {
          return false;
        }
        const projection = projectWhatsAppInboundMessage(message);
        const target = projection[0]?.protocolMessage?.key?.id;
        return target
          ? entries.some((item) => item.event.id === target)
          : extractMediaLink(message, projection, extractMediaKind(projection))?.album?.id ===
              albumId;
      }) ?? false
    );
  };

  const debouncer = createInboundDebouncer<BufferedMessage>({
    debounceMs: options.resolveDebounceMs() ?? 0,
    resolveDebounceMs: (entry, pending) =>
      !entry.replayId &&
      entry.event.revision &&
      (!pending ||
        (!isHistoryOnlyEdit(entry) && !pending.some((msg) => matchesBufferedEdit(msg, entry))))
        ? 0
        : entry.debounceMs,
    buildKey: (msg) => msg.debounceKey ?? buildKey(msg),
    shouldDebounce: (msg) => Boolean(msg.album || msg.replayId) || shouldDebounce(msg),
    maxWaitMs: (entry) =>
      entry.replayId || entry.album
        ? entry.turnAdoptionLifecycle?.deferredHeartbeatIntervalMs
        : undefined,
    shouldHoldFlush,
    onFlush: flushTurns((deliveries, createFlush) => {
      const receipts = deliveries.length > 1 ? deliveries.toSorted(byReceipt) : deliveries;
      const lifecycles = receipts.map((entry) => entry.turnAdoptionLifecycle);
      const first = lifecycles[0];
      const owner = lifecycles.at(-1)?.groupHistory;
      let groupHistory = owner;
      const firstHistory = first?.groupHistory;
      if (first && firstHistory && owner && lifecycles.length > 1) {
        lifecycles[0] = {
          ...first,
          onAdopted: async () => {
            await owner.settled();
            await first.onAdopted();
          },
        };
        groupHistory = {
          ...owner,
          capture: (sessionKey, snapshot) => {
            const ids = lifecycles.flatMap((item) => item?.groupHistory?.ingressId ?? []);
            const membership = firstHistory.capture(sessionKey, snapshot, ids);
            return owner.capture(sessionKey, snapshot, ids, membership);
          },
        };
      }
      const { lifecycle, settle, abandon, cancel } = fanInChannelIngressLifecycles(lifecycles);
      return createFlush({
        lifecycle,
        dispatch: async (admissionLifecycle) => {
          try {
            if (admissionLifecycle.abortSignal.aborted) {
              await cancel();
              return;
            }
            if (deliveries[0]?.replayId && (await hasUnsettledReplayMembers(deliveries))) {
              await abandon();
              return;
            }
            const revised =
              deliveries.some((entry) => entry.event.revision) &&
              (deliveries.length > 1 ||
                (groupHistory?.restoredIngressIds?.length ?? 0) > 1 ||
                deliveries[0]?.admission.conversation.kind === "direct")
                ? await applyBufferedEdits(deliveries)
                : deliveries;
            const album = deliveries[0]?.album;
            const header = album && revised.find((entry) => entry.album?.header);
            const orderedEntries = header ? revised.filter((item) => item !== header) : revised;
            if (album && orderedEntries.every((entry) => entry.album?.index !== undefined)) {
              orderedEntries.sort((a, b) => (a.album?.index ?? 0) - (b.album?.index ?? 0));
            }
            const last = orderedEntries.at(-1);
            if (!last) {
              await settle();
              await Promise.all(deliveries.map((entry) => options.markRead(entry.readReceipt)));
              return;
            }
            const turnLifecycle: WhatsAppIngressLifecycle = admissionLifecycle;
            turnLifecycle.onCancelled = lifecycle?.onCancelled;
            turnLifecycle.groupHistory = groupHistory;
            if (orderedEntries.some((entry) => entry.turnAdoptionLifecycle?.acceptMedia)) {
              const adopt = turnLifecycle.onAdopted;
              const accept = () => {
                for (const entry of orderedEntries) {
                  entry.turnAdoptionLifecycle?.acceptMedia?.();
                }
              };
              turnLifecycle.acceptMedia = accept;
              turnLifecycle.onAdopted = () => {
                accept();
                return adopt();
              };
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
                        (album && context.type === "media") ||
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
                  ...(album && {
                    media: orderedEntries[0]?.payload.media,
                    albumMedia: orderedEntries.flatMap(
                      ({ event, payload }) => inboundMedia(payload, event.id) ?? [],
                    ),
                  }),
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
                        batchedMessages: orderedEntries.map(({ event, payload, forwarded }) => {
                          const { body, structuredContext } = groupText(payload);
                          const part: WhatsAppGroupText = {
                            id: event.id,
                            timestamp: event.timestamp,
                            body,
                            structuredContext,
                          };
                          if (forwarded) {
                            part.forwarded = true;
                          }
                          return part;
                        }),
                      }
                    : last.group,
                event: { ...last.event, isBatched: true },
              };
            }
            if (album) {
              message.quote ??= header?.quote ?? orderedEntries.find((entry) => entry.quote)?.quote;
              const jids = header?.group?.mentions?.jids;
              if (jids?.length) {
                message.group = {
                  ...message.group,
                  mentions: {
                    jids: [...new Set([...jids, ...(message.group?.mentions?.jids ?? [])])],
                  },
                };
              }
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
    if (
      input.event.id &&
      input.event.revision &&
      input.admission.conversation.kind === "direct" &&
      input.admission.ingress.admission === "dispatch"
    ) {
      const targetJid = toWhatsappJid(input.admission.conversation.id);
      const quotedJid =
        input.event.revision === "revoke"
          ? targetJid
          : lookupInboundMessageMetaForTarget(input.admission.accountId, targetJid, input.event.id)
              ?.remoteJid;
      if (quotedJid) {
        cacheInboundMessageEdit(
          input.admission.accountId,
          quotedJid,
          input.event.id,
          input.event.revision === "revoke" ? null : { body: input.payload.body },
        );
      }
    }
    const history = input.turnAdoptionLifecycle?.groupHistory;
    const ids = history?.restoredIngressIds;
    let album = input.album;
    let key = album
      ? JSON.stringify([
          buildKey(input),
          senderKey(input),
          Boolean(input.platform.fromMe),
          Boolean(input.forwarded),
          album.id,
        ])
      : buildKey(input);
    if (input.event.revision && input.event.id) {
      for (const [albumKey, batch] of pendingKeys) {
        const original = batch.albumMembers?.get(input.event.id);
        if (original && buildKey(original) === key && matchesBufferedEdit(original, input)) {
          key = albumKey;
          album = original.album;
          break;
        }
      }
    }
    if (
      !album &&
      !input.event.revision &&
      !input.payload.channelStructuredContext?.some((entry) => entry.type === "media")
    ) {
      for (const [albumKey, batch] of pendingKeys) {
        if (!batch.albumMembers || batch.senderKey !== senderKey(input)) {
          continue;
        }
        const members = [...batch.albumMembers.values()];
        const photo = members.find((member) => !member.album?.header);
        if (
          photo &&
          buildKey(photo) === key &&
          !(await shouldBypassAlbum(input)) &&
          !(await shouldHoldFlush(members))
        ) {
          await debouncer.flushKey(albumKey);
        }
      }
    }
    let pending = pendingKeys.get(key);
    const replayId =
      ids?.at(-1) ??
      (history && pending?.members?.has(history.ingressId) ? pending.replayId : undefined);
    const message: BufferedMessage = {
      ...input,
      debounceKey: key,
      replayId,
      album,
      debounceMs: replayId
        ? (history?.replayPollMs ?? 0)
        : (options.resolveDebounceMs() ?? (album ? 1500 : 0)),
    };
    if (
      pending &&
      (pending.replayId !== replayId ||
        (!replayId &&
          !message.event.revision &&
          (pending.senderKey !== senderKey(message) ||
            pending.forwarded !== Boolean(message.forwarded))))
    ) {
      await debouncer.flushKey(key);
      pending = pendingKeys.get(key);
    }
    if (message.debounceMs > 0 && debouncer.shouldBuffer(message)) {
      message.debounceKeyTracked = true;
      const batch = pending ?? {
        count: 0,
        senderKey: senderKey(message),
        forwarded: Boolean(message.forwarded),
        replayId,
      };
      batch.count++;
      if (input.album && input.event.id) {
        (batch.albumMembers ??= new Map()).set(input.event.id, message);
      }
      if (ids) {
        batch.members ??= new Set(ids);
      }
      pendingKeys.set(key, batch);
      options.onPendingWorkChanged();
      notifyWork();
    }
    await debouncer.enqueue(message);
    const batch = replayId && pendingKeys.get(key);
    if (batch && batch.count === batch.members?.size) {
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
