import {
  createChannelInboundDebouncer,
  resolveInboundDebounceMs,
  shouldDebounceTextInbound,
} from "openclaw/plugin-sdk/channel-inbound";
import { fanInChannelIngressLifecycles } from "openclaw/plugin-sdk/channel-ingress-runtime";
import { extractErrorCode, formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { createRuntimeConfigReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { resolveSlackAccount } from "../accounts.js";
import { isSlackAppContext, normalizeSlackAppContextEntities } from "../agent-context.js";
import { draftReplySession, noteSlackDraftReply } from "../draft-message-boundaries.js";
import { resolveSlackThreadContext } from "../threading.js";
import { slackBatch, type SlackMessageEvent } from "../types.js";
import { hasSlackMessageTableBlock, resolveSlackMessageText } from "./block-text.js";
import { normalizeSlackChannelType } from "./channel-type.js";
import { stripSlackMentionsForCommandDetection } from "./commands.js";
import type { SlackMonitorContext } from "./context.js";
import type { SlackEventScope } from "./event-scope.js";
import type { SlackIngressTurnLifecycle } from "./ingress.types.js";
import type { SlackMediaPreparation } from "./media-types.js";
import {
  buildSlackMessageDispatchReplayKey,
  claimSlackMessageDispatchReplay,
  createSlackMessageDispatchReplayGuard,
  SlackMessageDispatchRetryError,
  type SlackMessageDispatchReplayClaim,
} from "./message-dispatch-dedupe.js";
import {
  buildSlackDebounceKey,
  buildTopLevelSlackConversationKey,
} from "./message-handler/debounce-key.js";
import { resolveSlackTimestampMs } from "./message-handler/timestamp.js";
import type {
  PreparedSlackMessage,
  SlackMessageSourceOptions,
  SlackQueuedReplyTarget,
} from "./message-handler/types.js";
import { getSlackThreadReplySessionKey } from "./session-run-targets.js";
import { createSlackThreadTsResolver } from "./thread-resolution.js";

const loadSlackMessagePipeline = createLazyRuntimeModule(
  () => import("./message-handler/pipeline.runtime.js"),
);

export type SlackMessageHandler = (
  message: SlackMessageEvent,
  opts: SlackMessageSourceOptions & {
    awaitDispatch?: boolean;
    turnAdoptionLifecycle?: SlackIngressTurnLifecycle;
  },
) => Promise<boolean>;

type SlackDispatchCompletion = ReturnType<typeof createDeferred<boolean>>;

type QueuedSlackMessageOptions = Parameters<SlackMessageHandler>[1] & {
  dispatchCompletion?: Omit<SlackDispatchCompletion, "promise">;
};

const RETRYABLE_FLUSH_MAX_ATTEMPTS = 3;

function isWithdrawnIngress(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true && extractErrorCode(signal.reason) === "superseded";
}

function createSlackBatchLifecycle(inputs: Parameters<typeof fanInChannelIngressLifecycles>[0]) {
  const sources = inputs.filter((source) => source !== undefined);
  const batch = fanInChannelIngressLifecycles(
    sources.map((source) => ({
      ...source,
      onAdopted: () =>
        isWithdrawnIngress(source.abortSignal)
          ? (source.onCancelled ?? source.onAbandoned).call(source)
          : source.onAdopted(),
    })),
  ).lifecycle;
  if (!batch) {
    return undefined;
  }
  const controller = new AbortController();
  const abort = () => {
    const failed = sources.find(
      (source) => source.abortSignal.aborted && !isWithdrawnIngress(source.abortSignal),
    );
    if (failed || sources.every((source) => source.abortSignal.aborted)) {
      controller.abort((failed ?? sources[0])?.abortSignal.reason);
    }
  };
  for (const source of sources) {
    source.abortSignal.addEventListener("abort", abort, { once: true });
  }
  abort();
  return {
    ...batch,
    abortSignal: controller.signal,
    onSettled: () => {
      for (const source of sources) {
        source.abortSignal.removeEventListener("abort", abort);
      }
    },
  };
}

function shouldDebounceSlackMessage(message: SlackMessageEvent, cfg: SlackMonitorContext["cfg"]) {
  const text = message.text ?? "";
  const textForCommandDetection = stripSlackMentionsForCommandDetection(text);
  return shouldDebounceTextInbound({
    text: textForCommandDetection,
    cfg,
    hasMedia:
      Boolean(message.files && message.files.length > 0) || hasSlackMessageTableBlock(message),
  });
}

export function createSlackMessageHandler(params: {
  ctx: SlackMonitorContext;
  abortSignal?: AbortSignal;
  trackEvent?: () => void;
  onPrepared?: (prepared: PreparedSlackMessage) => void;
}): SlackMessageHandler {
  const { ctx, trackEvent, onPrepared } = params;
  const readConfig = createRuntimeConfigReader(ctx.cfg);
  const dispatchReplayGuard = createSlackMessageDispatchReplayGuard({
    onDiskError: (error) =>
      ctx.runtime.error?.(
        `slack message dispatch dedupe persistence failed: ${formatErrorMessage(error)}`,
      ),
  });
  const { debouncer } = createChannelInboundDebouncer<{
    message: SlackMessageEvent;
    opts: QueuedSlackMessageOptions;
    debounceMs: number;
    buffered?: ReturnType<NonNullable<SlackIngressTurnLifecycle["onDebounceBuffered"]>>;
    replyRootSessionKey?: string;
    agentViewRootTs?: string;
    retry?: { attempt: number; runtimeContext: SlackMonitorContext };
  }>({
    cfg: ctx.cfg,
    channel: "slack",
    serializeImmediate: true,
    resolveDebounceMs: (entry) => entry.debounceMs,
    canAppend: (entry, [first]) =>
      entry.agentViewRootTs === first?.agentViewRootTs &&
      entry.replyRootSessionKey === first?.replyRootSessionKey &&
      entry.buffered?.laneKey === first?.buffered?.laneKey &&
      JSON.stringify(normalizeSlackAppContextEntities(entry.message.app_context)) ===
        JSON.stringify(normalizeSlackAppContextEntities(first?.message.app_context)),
    buildKey: (entry) =>
      buildSlackDebounceKey(entry.message, ctx.accountId, entry.opts.eventScope?.teamId),
    shouldDebounce: (entry) =>
      !entry.retry &&
      !entry.opts.eventScope &&
      entry.opts.source !== "block_action" &&
      shouldDebounceSlackMessage(entry.message, ctx.cfg),
    onFlush: (pending, createFlush) => {
      const entries = pending.filter(
        (entry) => !isWithdrawnIngress(entry.opts.turnAdoptionLifecycle?.abortSignal),
      );
      const withdrawn = pending.filter((entry) =>
        isWithdrawnIngress(entry.opts.turnAdoptionLifecycle?.abortSignal),
      );
      const batch =
        entries.length > 1
          ? createSlackBatchLifecycle(entries.map((entry) => entry.buffered?.lifecycle))
          : undefined;
      return createFlush({
        lifecycle: {
          abortSignal: AbortSignal.any(
            [
              params.abortSignal,
              ...(batch
                ? [batch.abortSignal]
                : entries.map((entry) => entry.opts.turnAdoptionLifecycle?.abortSignal)),
            ].filter((signal) => signal !== undefined),
          ),
        },
        dispatch: async (admissionLifecycle) => {
          const completions = pending
            .map((entry) => entry.opts.dispatchCompletion)
            .filter((completion) => completion !== undefined);
          const retry = entries.find((entry) => entry.retry)?.retry;
          let admittedContext = retry?.runtimeContext;
          let routingLifecycle: SlackIngressTurnLifecycle | undefined;
          try {
            await Promise.all(
              withdrawn.map(async (entry) => entry.opts.turnAdoptionLifecycle?.onCancelled?.()),
            );
            if (entries.length === 0) {
              for (const completion of completions) {
                completion.resolve(false);
              }
              return;
            }
            if ((await pending[0]?.opts.turnAdoptionLifecycle?.debouncePredecessor) === false) {
              await Promise.all(
                entries.map(async (entry) => entry.opts.turnAdoptionLifecycle?.onCancelled?.()),
              );
              for (const completion of completions) {
                completion.resolve(false);
              }
              return;
            }
            const runtimeContext = (admittedContext ??= await ctx.readRuntimeContext());
            admissionLifecycle.abortSignal.throwIfAborted();
            const preparedMedia: SlackMediaPreparation | undefined =
              entries.length > 1 ? new Map() : undefined;
            const refusedSilently = await (async function dispatchBatch(): Promise<boolean> {
              const flushedEntry = entries.at(-1);
              if (flushedEntry) {
                const teamId = flushedEntry.opts.eventScope?.teamId;
                const flushedKey = buildSlackDebounceKey(
                  flushedEntry.message,
                  ctx.accountId,
                  teamId,
                );
                const topLevelConversationKey = buildTopLevelSlackConversationKey(
                  flushedEntry.message,
                  ctx.accountId,
                  teamId,
                );
                if (flushedKey && topLevelConversationKey) {
                  const pendingKeys = pendingTopLevelDebounceKeys.get(topLevelConversationKey);
                  if (pendingKeys) {
                    pendingKeys.delete(flushedKey);
                    if (pendingKeys.size === 0) {
                      pendingTopLevelDebounceKeys.delete(topLevelConversationKey);
                    }
                  }
                }
              }
              const claims: SlackMessageDispatchReplayClaim[] = [];
              const releaseClaims = (error?: unknown) => {
                for (const handle of claims) {
                  handle.release(error === undefined ? {} : { error });
                }
              };
              const claimedKeys = new Map<string, number>();
              const surviving: typeof entries = [];
              let latestSurviving: (typeof entries)[number] | undefined;
              for (const entry of entries) {
                if (isWithdrawnIngress(entry.opts.turnAdoptionLifecycle?.abortSignal)) {
                  if (entry.opts.turnAdoptionLifecycle !== routingLifecycle) {
                    await entry.opts.turnAdoptionLifecycle?.onCancelled?.();
                  }
                  continue;
                }
                const replayKey = buildSlackMessageDispatchReplayKey({
                  accountId: ctx.accountId,
                  channelId: entry.message.channel,
                  ts: entry.message.ts,
                  teamId: entry.opts.eventScope?.teamId,
                });
                if (!replayKey) {
                  surviving.push(entry);
                  latestSurviving = entry;
                  continue;
                }
                const existingIndex = claimedKeys.get(replayKey);
                if (existingIndex !== undefined) {
                  const existing = surviving[existingIndex];
                  const merged = {
                    ...entry,
                    replyRootSessionKey: entry.replyRootSessionKey ?? existing?.replyRootSessionKey,
                    opts: {
                      ...entry.opts,
                      ...(existing?.opts.source === "app_mention"
                        ? { source: "app_mention" as const }
                        : {}),
                      ...(existing?.opts.wasMentioned ? { wasMentioned: true } : {}),
                    },
                  };
                  surviving[existingIndex] = merged;
                  latestSurviving = merged;
                  continue;
                }
                const claim = await claimSlackMessageDispatchReplay({
                  guard: dispatchReplayGuard,
                  key: replayKey,
                  onWaiting: () => {
                    const waiting = entry.buffered ? entries : [entry];
                    if (waiting.some((other) => other.message.ts !== entry.message.ts)) {
                      return;
                    }
                    for (const twin of waiting) {
                      twin.opts.turnAdoptionLifecycle?.onDispatchWaiting?.();
                    }
                    admissionLifecycle.onDeferred();
                  },
                }).catch((error: unknown) => {
                  releaseClaims(error);
                  throw error;
                });
                if (claim.kind === "claimed") {
                  claims.push(claim.handle);
                  claimedKeys.set(replayKey, surviving.length);
                  surviving.push(entry);
                  latestSurviving = entry;
                }
              }
              const commitClaims = async () => {
                for (const handle of claims) {
                  await handle.commit();
                }
              };
              const last = latestSurviving;
              if (!last) {
                releaseClaims();
                return false;
              }
              const parts =
                surviving.length === 1
                  ? undefined
                  : surviving.map((entry) => ({
                      text: resolveSlackMessageText(entry.message, {
                        preserveMessageTextWhitespace: true,
                      }),
                      attachments: entry.message.attachments,
                    }));
              const content: SlackMessageEvent[typeof slackBatch] = parts ? { parts } : undefined;
              const combinedMentioned = surviving.some((entry) => Boolean(entry.opts.wasMentioned));
              const syntheticMessage = {
                ...last.message,
                text: parts
                  ? parts
                      .map((part) => part.text)
                      .filter(Boolean)
                      .join("\n")
                  : (last.message.text ?? ""),
                blocks: parts ? undefined : last.message.blocks,
                attachments: parts
                  ? parts.flatMap((part) => part.attachments ?? [])
                  : last.message.attachments,
                [slackBatch]: content,
                [draftReplySession]: last.replyRootSessionKey,
              };
              const sourceMessageIds = surviving.flatMap((entry) =>
                entry.message.ts ? [entry.message.ts] : [],
              );
              const {
                dispatchCompletion: _completion,
                awaitDispatch: _awaitDispatch,
                turnAdoptionLifecycle: lastLifecycle,
                ...lastOpts
              } = last.opts;
              const turnAdoptionLifecycle = batch ?? lastLifecycle;
              let visibleDrop = false;
              let settlementHandedOff = false;
              try {
                admissionLifecycle.abortSignal.throwIfAborted();
                const { prepareSlackMessage, dispatchPreparedSlackMessage } =
                  await loadSlackMessagePipeline();
                admissionLifecycle.abortSignal.throwIfAborted();
                const prepared = await prepareSlackMessage({
                  ctx: runtimeContext,
                  account: resolveSlackAccount({
                    cfg: runtimeContext.cfg,
                    accountId: ctx.accountId,
                  }),
                  message: syntheticMessage,
                  opts: {
                    ...lastOpts,
                    preparedMedia,
                    senderAuthentication: surviving.every(
                      (entry) => entry.opts.senderAuthentication === "verified",
                    )
                      ? "verified"
                      : "asserted",
                    wasMentioned: combinedMentioned || last.opts.wasMentioned,
                    sourceMessageIds,
                    abortSignal: admissionLifecycle.abortSignal,
                    isRuntimePolicyCurrent: runtimeContext.isRuntimePolicyCurrent,
                    onVisibleDrop: () => {
                      visibleDrop = true;
                    },
                  },
                });
                if (!prepared) {
                  if (visibleDrop) {
                    await commitClaims();
                    return false;
                  }
                  releaseClaims();
                  return true;
                }
                if (
                  surviving.some((entry) =>
                    isWithdrawnIngress(entry.opts.turnAdoptionLifecycle?.abortSignal),
                  )
                ) {
                  releaseClaims();
                  return dispatchBatch();
                }
                if (batch) {
                  routingLifecycle ??= lastLifecycle;
                  await routingLifecycle?.onSessionRouted?.(
                    prepared.route.sessionKey,
                    batch.onAdoptionFinalizing,
                    batch.abortSignal,
                  );
                } else {
                  await lastLifecycle?.onSessionRouted?.(prepared.route.sessionKey);
                }
                admissionLifecycle.abortSignal.throwIfAborted();
                if (
                  surviving.some((entry) =>
                    isWithdrawnIngress(entry.opts.turnAdoptionLifecycle?.abortSignal),
                  )
                ) {
                  releaseClaims();
                  return dispatchBatch();
                }
                const deferredHeartbeatIntervals = [
                  turnAdoptionLifecycle?.deferredHeartbeatIntervalMs,
                  admissionLifecycle.deferredHeartbeatIntervalMs,
                ].filter(
                  (interval): interval is number =>
                    interval !== undefined && Number.isFinite(interval) && interval > 0,
                );
                let queuedReplyTarget: SlackQueuedReplyTarget | undefined;
                prepared.turnAdoptionLifecycle = {
                  ...turnAdoptionLifecycle,
                  admission: "exclusive",
                  readQueuedReplyTarget: parts ? () => queuedReplyTarget : undefined,
                  queuedMessage:
                    parts && prepared.ctxPayload.BodyForAgent
                      ? {
                          original: prepared.ctxPayload.BodyForAgent.trim(),
                          read: async (signal) => {
                            queuedReplyTarget = undefined;
                            signal.throwIfAborted();
                            const remaining = surviving.flatMap((entry, index) =>
                              isWithdrawnIngress(entry.opts.turnAdoptionLifecycle?.abortSignal)
                                ? []
                                : [{ message: entry.message, part: parts[index]! }],
                            );
                            const latest = remaining.at(-1)?.message;
                            if (remaining.length === parts.length || !latest) {
                              return undefined;
                            }
                            const text = content!.render!(
                              remaining.map((entry) => entry.part),
                            ).trim();
                            const target = resolveSlackThreadContext({
                              message: latest,
                              replyToMode: prepared.replyToMode,
                              isDirectMessage: prepared.isDirectMessage,
                            });
                            if (target.messageTs) {
                              queuedReplyTarget = {
                                messageId: target.messageTs,
                                threadId: prepared.forcedReplyThreadTs ?? target.messageThreadId,
                                replyToId: target.replyToId,
                                promptThreadId:
                                  prepared.ctxPayload.MessageThreadId ===
                                  prepared.ctxPayload.MessageSid
                                    ? target.messageThreadId
                                    : prepared.ctxPayload.MessageThreadId,
                                timestamp: resolveSlackTimestampMs(latest.ts),
                              };
                            }
                            return text;
                          },
                        }
                      : undefined,
                  abortSignal: turnAdoptionLifecycle?.abortSignal ?? admissionLifecycle.abortSignal,
                  onAdopted: async () => {
                    settlementHandedOff = true;
                    await commitClaims();
                    await turnAdoptionLifecycle?.onAdopted();
                    await admissionLifecycle.onAdopted();
                  },
                  onDeferred: () => {
                    turnAdoptionLifecycle?.onDeferred();
                    const admissionAccepted = admissionLifecycle.onDeferred();
                    if (admissionAccepted === false) {
                      return false;
                    }
                    settlementHandedOff = true;
                    return undefined;
                  },
                  onDeferredHeartbeat: () => {
                    turnAdoptionLifecycle?.onDeferredHeartbeat?.();
                    admissionLifecycle.onDeferredHeartbeat?.();
                  },
                  ...(deferredHeartbeatIntervals.length > 0
                    ? { deferredHeartbeatIntervalMs: Math.min(...deferredHeartbeatIntervals) }
                    : {}),
                  onAbandoned: () => {
                    settlementHandedOff = true;
                    releaseClaims();
                    void turnAdoptionLifecycle?.onAbandoned();
                    void admissionLifecycle.onAbandoned();
                  },
                  onDropped: turnAdoptionLifecycle?.onDropped
                    ? async (reason) => {
                        settlementHandedOff = true;
                        const outcomes = await Promise.allSettled(
                          [turnAdoptionLifecycle, admissionLifecycle].map(async (lifecycle) =>
                            lifecycle?.onDropped
                              ? lifecycle.onDropped(reason)
                              : lifecycle?.onAbandoned?.(),
                          ),
                        );
                        const failure = outcomes.find((result) => result.status === "rejected");
                        if (failure?.status === "rejected") {
                          releaseClaims(failure.reason);
                          throw failure.reason;
                        }
                        await commitClaims();
                      }
                    : undefined,
                };
                onPrepared?.(prepared);
                if (surviving.length > 1 && sourceMessageIds.length > 0) {
                  prepared.ctxPayload.MessageSids = sourceMessageIds;
                  prepared.ctxPayload.MessageSidFirst = sourceMessageIds[0];
                  prepared.ctxPayload.MessageSidLast = sourceMessageIds.at(-1);
                }
                await dispatchPreparedSlackMessage(prepared);
                if (!turnAdoptionLifecycle && !settlementHandedOff) {
                  await commitClaims();
                } else if (!settlementHandedOff) {
                  releaseClaims();
                }
                return false;
              } catch (error) {
                releaseClaims(error);
                throw error;
              }
            })();
            for (const completion of completions) {
              completion.resolve(refusedSilently);
            }
          } catch (error) {
            const runtimeContext = admittedContext;
            if (
              runtimeContext &&
              (retry?.attempt ?? 0) < RETRYABLE_FLUSH_MAX_ATTEMPTS &&
              error instanceof SlackMessageDispatchRetryError &&
              !entries.some((entry) => entry.opts.eventScope || entry.opts.dispatchCompletion)
            ) {
              await Promise.all(
                entries.map((entry) =>
                  debouncer.enqueue({
                    ...entry,
                    retry: { attempt: (retry?.attempt ?? 0) + 1, runtimeContext },
                  }),
                ),
              );
              return;
            }
            for (const completion of completions) {
              completion.reject(error);
            }
            throw error;
          }
        },
      });
    },
    onError: (err) => {
      ctx.runtime.error?.(`slack inbound debounce flush failed: ${formatErrorMessage(err)}`);
    },
  });
  const threadTsResolvers = new WeakMap<
    SlackEventScope["client"],
    ReturnType<typeof createSlackThreadTsResolver>
  >();
  const pendingTopLevelDebounceKeys = new Map<string, Set<string>>();

  async function enqueueSlackMessage(
    message: SlackMessageEvent,
    opts: Parameters<SlackMessageHandler>[1],
  ): Promise<SlackDispatchCompletion | undefined> {
    if (opts.source === "message" && message.type !== "message") {
      return undefined;
    }
    if (
      opts.source === "message" &&
      message.subtype &&
      message.subtype !== "file_share" &&
      message.subtype !== "bot_message" &&
      message.subtype !== "thread_broadcast"
    ) {
      return undefined;
    }
    ctx.rememberSlackChannelType(message.channel, message.channel_type, opts.eventScope);
    trackEvent?.();
    const client = opts.eventScope?.client ?? ctx.app.client;
    let threadTsResolver = threadTsResolvers.get(client);
    if (!threadTsResolver) {
      threadTsResolver = createSlackThreadTsResolver({ client });
      threadTsResolvers.set(client, threadTsResolver);
    }
    const resolvedMessage = await threadTsResolver.resolve({
      message,
      source: opts.source,
      ...(opts.turnAdoptionLifecycle ? { turnAdoptionLifecycle: opts.turnAdoptionLifecycle } : {}),
    });
    const teamId = opts.eventScope?.teamId;
    let replyRootSessionKey = noteSlackDraftReply(ctx, resolvedMessage, teamId);
    const { channel, channel_type, thread_ts, ts } = resolvedMessage;
    if (
      !replyRootSessionKey &&
      thread_ts &&
      thread_ts !== ts &&
      normalizeSlackChannelType(
        channel_type ?? ctx.recallSlackChannelType(channel, opts.eventScope),
        channel,
      ) !== "im"
    ) {
      replyRootSessionKey = getSlackThreadReplySessionKey(ctx, {
        channelId: channel,
        threadTs: thread_ts,
        eventScope: opts.eventScope,
      });
    }
    const debounceKey = buildSlackDebounceKey(resolvedMessage, ctx.accountId, teamId);
    const conversationKey = buildTopLevelSlackConversationKey(
      resolvedMessage,
      ctx.accountId,
      teamId,
    );
    const debounceMs = resolveInboundDebounceMs({ cfg: readConfig(), channel: "slack" });
    const canDebounce =
      !opts.eventScope &&
      opts.source !== "block_action" &&
      debounceMs > 0 &&
      shouldDebounceSlackMessage(resolvedMessage, ctx.cfg);
    let agentViewRootTs: string | undefined;
    if (canDebounce && conversationKey && channel.startsWith("D")) {
      if (isSlackAppContext(resolvedMessage.app_context)) {
        await ctx.recordSlackAgentView();
      }
      if (await ctx.isSlackAgentView()) {
        agentViewRootTs = ts;
      }
    }
    if (!canDebounce && conversationKey) {
      const pendingKeys = pendingTopLevelDebounceKeys.get(conversationKey);
      if (pendingKeys && pendingKeys.size > 0) {
        const keysToFlush = Array.from(pendingKeys);
        for (const pendingKey of keysToFlush) {
          await debouncer.flushKey(pendingKey);
        }
      }
    }
    if (canDebounce && debounceKey && conversationKey) {
      const pendingKeys = pendingTopLevelDebounceKeys.get(conversationKey) ?? new Set<string>();
      pendingKeys.add(debounceKey);
      pendingTopLevelDebounceKeys.set(conversationKey, pendingKeys);
    }
    const dispatchCompletion = opts.awaitDispatch ? createDeferred<boolean>() : undefined;
    await debouncer.enqueue({
      debounceMs,
      agentViewRootTs,
      buffered:
        canDebounce && debounceKey ? opts.turnAdoptionLifecycle?.onDebounceBuffered?.() : undefined,
      message: resolvedMessage,
      replyRootSessionKey,
      opts: {
        ...opts,
        ...(dispatchCompletion
          ? {
              dispatchCompletion: {
                resolve: dispatchCompletion.resolve,
                reject: dispatchCompletion.reject,
              },
            }
          : {}),
      },
    });
    return dispatchCompletion;
  }

  return async (message, opts) => {
    const dispatchCompletion = await enqueueSlackMessage(message, opts);
    return (await dispatchCompletion?.promise) ?? false;
  };
}
