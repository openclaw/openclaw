import { Routes } from "discord-api-types/v10";
import {
  createChannelInboundDebouncer,
  resolveInboundDebounceMs,
  shouldDebounceTextInbound,
} from "openclaw/plugin-sdk/channel-inbound";
import { fanInChannelIngressLifecycles } from "openclaw/plugin-sdk/channel-ingress-runtime";
import {
  createChannelRunQueue,
  resolveChannelMessageSourceReplyDeliveryMode,
} from "openclaw/plugin-sdk/channel-outbound";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { createRuntimeConfigReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { danger } from "openclaw/plugin-sdk/runtime-env";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import type { Client } from "../internal/discord.js";
import { withDiscordRequestAuthority } from "../internal/request-authority.js";
import { createDiscordHistoryEditWindow, type DiscordHistoryEditWindow } from "./history-edits.js";
import type { DiscordIngressDispatchResult, DiscordIngressLifecycle } from "./ingress.js";
import type { DiscordMessageEvent } from "./listeners.js";
import { createDiscordLivePolicyReader, type DiscordLivePolicyReader } from "./live-policy.js";
import { createDiscordAvatarResolver } from "./message-avatar.js";
import { resolveDiscordMessageChannelId } from "./message-channel-info.js";
import {
  hasDiscordMessageStickers,
  resolveDiscordReferencedReplyMessage,
  resolveDiscordReferencedReplyMessageId,
} from "./message-forwarded.js";
import type { DiscordMessagePreflightParams } from "./message-handler.preflight.types.js";
import { resolveDiscordMessageText } from "./message-text.js";
import type { DiscordMonitorStatusSink } from "./status.js";

type DiscordMessageHandlerParams = Omit<
  DiscordMessagePreflightParams,
  "ackReactionScope" | "groupPolicy" | "data" | "client"
> & {
  readPolicy?: DiscordLivePolicyReader;
  setStatus?: DiscordMonitorStatusSink;
  abortSignal?: AbortSignal;
};

const loadMessagePreflightRuntime = createLazyRuntimeModule(
  () => import("./message-handler.preflight.js"),
);

const loadMessageProcessRuntime = createLazyRuntimeModule(
  () => import("./message-handler.process.js"),
);

type DiscordMessageDispatcher = (
  data: DiscordMessageEvent,
  client: Client,
  options?: { abortSignal?: AbortSignal; turnAdoptionLifecycle?: DiscordIngressLifecycle },
) => Promise<DiscordIngressDispatchResult | void>;

type DiscordMessageDispatcherWithLifecycle = DiscordMessageDispatcher & {
  deactivate: () => Promise<void>;
  notifyDeadLetter: (
    data: DiscordMessageEvent,
    client: Client,
    signal: AbortSignal,
  ) => Promise<void>;
};

export function createDiscordMessageDispatcher(
  params: DiscordMessageHandlerParams,
): DiscordMessageDispatcherWithLifecycle {
  const readPolicy =
    params.readPolicy ??
    createDiscordLivePolicyReader({
      ...params,
      discordConfig: {
        ...params.discordConfig,
        dmPolicy: params.dmPolicy,
        allowFrom: params.allowFrom,
        guilds: params.guildEntries,
        dm: {
          ...params.discordConfig?.dm,
          enabled: params.dmEnabled,
          groupEnabled: params.groupDmEnabled,
          groupChannels: params.groupDmChannels,
        },
      },
      resolvedAllowlist: { guildEntries: params.guildEntries, allowFrom: params.allowFrom },
    });
  const readConfig = createRuntimeConfigReader(params.cfg);
  const skippedCleanup = new Set<() => Promise<void>>();
  const runQueue = createChannelRunQueue({
    setStatus: params.setStatus,
    abortSignal: params.abortSignal,
    onError: (error) => {
      params.runtime.error(danger(`discord message run failed: ${String(error)}`));
    },
  });
  let lifecycleActive = !params.abortSignal?.aborted;
  const pendingTasks = new Set<Promise<void>>();
  const onAbort = () => void cleanupSkippedQueuedMessages();

  async function cleanupSkippedQueuedMessages() {
    params.abortSignal?.removeEventListener("abort", onAbort);
    if (!lifecycleActive && skippedCleanup.size === 0) {
      return;
    }
    lifecycleActive = false;
    const cleanups = [...skippedCleanup];
    skippedCleanup.clear();
    for (const cleanup of cleanups) {
      await cleanup();
    }
  }

  if (params.abortSignal?.aborted) {
    void cleanupSkippedQueuedMessages();
  } else {
    params.abortSignal?.addEventListener("abort", onAbort, { once: true });
  }
  const dispatcherShutdown = new AbortController();
  const avatarResolver = createDiscordAvatarResolver();
  const preflightMessage = async (
    data: DiscordMessageEvent,
    client: Client,
    options: Pick<DiscordMessagePreflightParams, "abortSignal" | "batch" | "turnAdoptionLifecycle">,
  ) => {
    const policy = await readPolicy();
    const { preflightDiscordMessage } = await loadMessagePreflightRuntime();
    return await preflightDiscordMessage({
      ...params,
      ...policy,
      ...options,
      readPolicy,
      isPolicyCurrent: policy.isCurrent,
      avatarResolver,
      ackReactionScope:
        params.discordConfig?.ackReactionScope ??
        policy.cfg.messages?.ackReactionScope ??
        "group-mentions",
      data,
      client,
    });
  };

  type DiscordDebounceEntry = {
    data: DiscordMessageEvent;
    client: Client;
    abortSignal?: AbortSignal;
    turnAdoptionLifecycle?: DiscordIngressLifecycle;
    debounceKey?: string;
    replyEdits?: { window: DiscordHistoryEditWindow; stop: () => void };
    prepared?: Awaited<
      ReturnType<typeof import("./message-debounce.js").prepareDiscordDebounceSource>
    >;
  };
  const pendingDebounceEntries = new Set<DiscordDebounceEntry>();
  const pendingCancellationSettlements = new Set<Promise<void>>();
  const { debouncer } = createChannelInboundDebouncer<DiscordDebounceEntry>({
    cfg: params.cfg,
    channel: "discord",
    resolveDebounceMs: () => resolveInboundDebounceMs({ cfg: readConfig(), channel: "discord" }),
    buildKey: (entry) => entry.debounceKey,
    canAppend: (entry, pending) => !entry.prepared?.separate && !pending.at(-1)?.prepared?.separate,
    shouldDebounce: (entry) => {
      const message = entry.data.message;
      if (!message) {
        return false;
      }
      const baseText = resolveDiscordMessageText(message, { includeForwarded: false });
      return shouldDebounceTextInbound({
        text: baseText,
        cfg: params.cfg,
        hasMedia:
          (message.attachments && message.attachments.length > 0) ||
          hasDiscordMessageStickers(message),
      });
    },
    onFlush: (entries, createFlush) => {
      const ingress = fanInChannelIngressLifecycles(
        entries.map((entry) => entry.turnAdoptionLifecycle),
      );
      return createFlush({
        lifecycle: ingress.lifecycle,
        dispatch: async (admissionLifecycle) => {
          const last = entries.at(-1);
          for (const entry of entries) {
            pendingDebounceEntries.delete(entry);
            if (entry !== last) {
              entry.replyEdits?.stop();
            }
          }
          if (!last) {
            return;
          }
          const abortSignal = last.abortSignal;
          try {
            if (abortSignal?.aborted) {
              await ingress.cancel();
              return;
            }
            const ctx = await racePromiseWithAbortSignal(
              () =>
                preflightMessage(last.data, last.client, {
                  abortSignal,
                  batch: entries.map(
                    (entry) => entry.prepared?.source ?? { message: entry.data.message },
                  ),
                  turnAdoptionLifecycle: admissionLifecycle,
                }),
              abortSignal,
            );
            if (abortSignal?.aborted) {
              await ingress.cancel();
              return;
            }
            if (!ctx) {
              await ingress.settle();
              return;
            }
            const { promise: pending, resolve: resolvePending } = createDeferred();
            pendingTasks.add(pending);
            const settlePending = () => {
              pendingTasks.delete(pending);
              resolvePending();
            };
            const cleanupSkipped = async () => {
              try {
                await ingress.cancel();
              } catch (error) {
                try {
                  params.runtime.error(
                    danger(`discord queued message cleanup failed: ${String(error)}`),
                  );
                } catch {}
              } finally {
                settlePending();
              }
            };
            if (!lifecycleActive) {
              void cleanupSkipped();
              return;
            }
            skippedCleanup.add(cleanupSkipped);
            runQueue.enqueue(ctx.message.id, async ({ lifecycleSignal }) => {
              skippedCleanup.delete(cleanupSkipped);
              try {
                const processAbortSignal =
                  ctx.abortSignal && lifecycleSignal
                    ? AbortSignal.any([ctx.abortSignal, lifecycleSignal])
                    : (ctx.abortSignal ?? lifecycleSignal);
                const shutdown = new AbortController();
                const abortTurn = () => shutdown.abort(processAbortSignal?.reason);
                const detach = () => processAbortSignal?.removeEventListener("abort", abortTurn);
                let adopted = false;
                let processing: Promise<void> | undefined;
                try {
                  await racePromiseWithAbortSignal(async () => {
                    if (processAbortSignal?.aborted) {
                      abortTurn();
                    } else {
                      processAbortSignal?.addEventListener("abort", abortTurn, { once: true });
                    }
                    const { processDiscordMessage } = await loadMessageProcessRuntime();
                    processing = processDiscordMessage(
                      {
                        ...ctx,
                        abortSignal: AbortSignal.any([
                          admissionLifecycle.abortSignal,
                          shutdown.signal,
                        ]),
                        turnAdoptionLifecycle: {
                          ...admissionLifecycle,
                          onAdopted: async () => {
                            adopted = true;
                            detach();
                            try {
                              await admissionLifecycle.onAdopted();
                            } catch (error) {
                              adopted = false;
                              if (processAbortSignal?.aborted) {
                                abortTurn();
                              }
                              throw error;
                            }
                          },
                        },
                      },
                      last.replyEdits?.window,
                    );
                    await processing;
                  }, processAbortSignal);
                  if (processAbortSignal?.aborted) {
                    await ingress.cancel();
                  } else {
                    await ingress.settle();
                  }
                } catch (error) {
                  if (processAbortSignal?.aborted) {
                    void processing?.catch((err: unknown) => {
                      if (adopted) {
                        try {
                          params.runtime.error(
                            danger(`discord adopted message run failed: ${String(err)}`),
                          );
                        } catch {}
                      }
                    });
                    await ingress.cancel();
                  } else {
                    await ingress.abandon(error);
                    throw error;
                  }
                } finally {
                  detach();
                }
              } finally {
                settlePending();
              }
            });
            await pending;
          } catch (error) {
            if (abortSignal?.aborted) {
              await ingress.cancel();
              return;
            }
            throw error;
          } finally {
            last.replyEdits?.stop();
          }
        },
      });
    },
    onError: (err) => {
      params.runtime.error(danger(`discord debounce flush failed: ${String(err)}`));
    },
    onCancel: (entries) => {
      for (const entry of entries) {
        pendingDebounceEntries.delete(entry);
        entry.replyEdits?.stop();
        const settlement = fanInChannelIngressLifecycles([entry.turnAdoptionLifecycle])
          .cancel()
          .catch((error: unknown) => {
            params.runtime.error(
              danger(`discord ingress cancellation settlement failed: ${String(error)}`),
            );
          })
          .finally(() => {
            pendingCancellationSettlements.delete(settlement);
          });
        pendingCancellationSettlements.add(settlement);
      }
    },
  });

  const dispatchMessage = async (
    data: DiscordMessageEvent,
    client: Client,
    options?: { abortSignal?: AbortSignal; turnAdoptionLifecycle?: DiscordIngressLifecycle },
  ): Promise<DiscordIngressDispatchResult> => {
    const abortSignal = options?.abortSignal
      ? AbortSignal.any([options.abortSignal, dispatcherShutdown.signal])
      : dispatcherShutdown.signal;
    try {
      abortSignal.throwIfAborted();
      const msgAuthorId = data.message?.author?.id ?? data.author?.id;
      if (params.botUserId && msgAuthorId === params.botUserId) {
        return { kind: "completed" };
      }
      const entry: DiscordDebounceEntry = {
        data,
        client,
        abortSignal,
        turnAdoptionLifecycle: options?.turnAdoptionLifecycle,
      };
      const channelId =
        data.message &&
        resolveDiscordMessageChannelId({ message: data.message, eventChannelId: data.channel_id });
      const author = data.author;
      if (channelId && author?.id) {
        const replyTargetId = resolveDiscordReferencedReplyMessageId(data.message);
        entry.debounceKey = `discord:${params.accountId}:${channelId}:${author.id}:reply:${replyTargetId ?? "none"}`;
        if (!data.guild_id && replyTargetId && debouncer.shouldBuffer(entry)) {
          const target = resolveDiscordReferencedReplyMessage(data.message);
          if (target?.channelId === channelId && target.id === replyTargetId && target.author) {
            const window = createDiscordHistoryEditWindow(client, channelId);
            entry.replyEdits = { window, stop: window.subscribe(target) };
          }
        }
        if (data.guild_id && debouncer.shouldBuffer(entry)) {
          entry.prepared = await racePromiseWithAbortSignal(async () => {
            const { prepareDiscordDebounceSource } = await import("./message-debounce.js");
            const { guildEntries, cfg, discordConfig } = await readPolicy();
            return await prepareDiscordDebounceSource(
              {
                author,
                data,
                client,
                abortSignal,
                cfg,
                discordConfig,
                accountId: params.accountId,
                guildEntries,
                botUserId: params.botUserId,
              },
              channelId,
              replyTargetId,
            );
          }, abortSignal);
          abortSignal.throwIfAborted();
        }
        pendingDebounceEntries.add(entry);
      }
      await debouncer.enqueue(entry);
      return { kind: options?.turnAdoptionLifecycle ? "deferred" : "completed" };
    } catch (err) {
      if (abortSignal.aborted) {
        if (options?.turnAdoptionLifecycle) {
          await fanInChannelIngressLifecycles([options.turnAdoptionLifecycle]).cancel();
          return { kind: "deferred" };
        }
        return { kind: "failed-retryable", error: abortSignal.reason };
      }
      params.runtime.error(danger(`handler failed: ${String(err)}`));
      if (options?.turnAdoptionLifecycle) {
        throw err;
      }
      return { kind: "completed" };
    }
  };

  const handler: DiscordMessageDispatcherWithLifecycle = (data, client, options) => {
    const result = dispatchMessage(data, client, options);
    return options?.turnAdoptionLifecycle ? result : result.then(() => undefined);
  };

  handler.notifyDeadLetter = async (data, client, signal) => {
    const abortSignal = AbortSignal.any([
      signal,
      dispatcherShutdown.signal,
      ...(params.abortSignal ? [params.abortSignal] : []),
    ]);
    const ctx = await preflightMessage(data, client, { abortSignal });
    if (!ctx) {
      params.runtime.error(
        danger(
          `discord ingress: dead-letter notice suppressed for ${data.message.id} (access or reply policy denied, or authority expired)`,
        ),
      );
      return;
    }
    const assertCurrent = () => {
      abortSignal.throwIfAborted();
      if (!lifecycleActive || ctx.isPolicyCurrent?.() !== true) {
        throw new Error("discord dead-letter notice suppressed: access authority expired");
      }
      if (
        resolveChannelMessageSourceReplyDeliveryMode({
          cfg: readConfig(),
          ctx: {
            ChatType: ctx.isDirectMessage
              ? "direct"
              : ctx.isGroupDm
                ? "group"
                : ctx.isGuildMessage
                  ? "channel"
                  : undefined,
            InboundEventKind: ctx.inboundEventKind,
          },
        }) === "message_tool_only"
      ) {
        throw new Error("discord dead-letter notice suppressed: source-reply policy");
      }
    };
    assertCurrent();
    await withDiscordRequestAuthority(assertCurrent, () =>
      client.rest.post(Routes.channelMessages(ctx.messageChannelId), {
        body: {
          content: "⚠️ Couldn't process this message after repeated failures. Please try again.",
          message_reference: { message_id: data.message.id, fail_if_not_exists: false },
          allowed_mentions: { parse: [], replied_user: false },
        },
      }),
    );
  };

  handler.deactivate = async () => {
    dispatcherShutdown.abort(new Error("discord-message-handler-deactivated"));
    const pendingKeys = new Set(
      [...pendingDebounceEntries]
        .map((entry) => entry.debounceKey)
        .filter((key) => key !== undefined),
    );
    for (const key of pendingKeys) {
      debouncer.cancelKey(key);
    }
    pendingDebounceEntries.clear();
    await Promise.allSettled(pendingCancellationSettlements);
    runQueue.deactivate();
    await cleanupSkippedQueuedMessages();
    await debouncer.drain();
    await Promise.allSettled(pendingTasks);
  };

  return handler;
}
