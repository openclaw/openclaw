import {
  createChannelInboundDebouncer,
  resolveInboundDebounceMs,
  shouldDebounceTextInbound,
} from "openclaw/plugin-sdk/channel-inbound";
import { fanInChannelIngressLifecycles } from "openclaw/plugin-sdk/channel-ingress-runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { createRuntimeConfigReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { resolveSlackAccount } from "../accounts.js";
import { isSlackAppContext } from "../agent-context.js";
import { draftReplySession, noteSlackDraftReply } from "../draft-message-boundaries.js";
import type { SlackMessageEvent } from "../types.js";
import { hasSlackMessageTableBlock, resolveSlackMessageText } from "./block-text.js";
import { normalizeSlackChannelType } from "./channel-type.js";
import { stripSlackMentionsForCommandDetection } from "./commands.js";
import type { SlackMonitorContext } from "./context.js";
import type { SlackEventScope } from "./event-scope.js";
import type { SlackIngressTurnLifecycle } from "./ingress.types.js";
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
import type { PreparedSlackMessage, SlackMessageSourceOptions } from "./message-handler/types.js";
import { getSlackThreadReplySessionKey } from "./session-run-targets.js";
import { createSlackThreadTsResolver } from "./thread-resolution.js";

const loadSlackMessagePipeline = createLazyRuntimeModule(
  () => import("./message-handler/pipeline.runtime.js"),
);

export type SlackMessageHandler = (
  message: SlackMessageEvent,
  opts: SlackMessageSourceOptions & {
    /** Wait until any inbound debounce flush and dispatch has completed. */
    awaitDispatch?: boolean;
    /** Durable ingress ownership carried into reply-lane adoption. */
    turnAdoptionLifecycle?: SlackIngressTurnLifecycle;
  },
) => Promise<boolean>;

/** Resolves true when a gate refused the message without a sender-visible notice. */
type SlackDispatchCompletion = ReturnType<typeof createDeferred<boolean>>;

type QueuedSlackMessageOptions = Parameters<SlackMessageHandler>[1] & {
  dispatchCompletion?: Omit<SlackDispatchCompletion, "promise">;
};

const RETRYABLE_FLUSH_MAX_ATTEMPTS = 3;
const QUEUED_MESSAGE_REFRESH_TIMEOUT_MS = 30_000;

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
  /** Called on each inbound event to update liveness tracking. */
  trackEvent?: () => void;
  /** Called after access/routing preparation accepts a human message. */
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
      entry.buffered?.laneKey === first?.buffered?.laneKey,
    buildKey: (entry) =>
      buildSlackDebounceKey(entry.message, ctx.accountId, entry.opts.eventScope?.teamId),
    // A tap's button acknowledgement belongs to its own flush, so taps never join a batch.
    shouldDebounce: (entry) =>
      !entry.retry &&
      !entry.opts.eventScope &&
      entry.opts.source !== "block_action" &&
      shouldDebounceSlackMessage(entry.message, ctx.cfg),
    onFlush: (entries, createFlush) =>
      createFlush({
        lifecycle: {
          abortSignal: AbortSignal.any(
            [
              params.abortSignal,
              ...entries.map((entry) => entry.opts.turnAdoptionLifecycle?.abortSignal),
            ].filter((signal) => signal !== undefined),
          ),
        },
        dispatch: async (admissionLifecycle) => {
          const completions = entries
            .map((entry) => entry.opts.dispatchCompletion)
            .filter((completion) => completion !== undefined);
          const retry = entries.find((entry) => entry.retry)?.retry;
          let admittedContext = retry?.runtimeContext;
          try {
            // Same-key rows may arrive after the previous flush sealed but before it routed.
            // Only the first row checks: the rest are members, not successors, of this flush.
            if ((await entries[0]?.opts.turnAdoptionLifecycle?.debouncePredecessor) === false) {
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
            const refusedSilently = await (async (): Promise<boolean> => {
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
              // Logical-identity claims: Slack sends message + app_mention twins with
              // distinct event_ids for one post, so the durable queue cannot dedupe
              // them. Same-flush twins share one claim and one logical message while
              // retaining the latest event's routing and any earlier mention.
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
                      // The twin owns its own order, not the new messages in this batch.
                      return;
                    }
                    for (const twin of waiting) {
                      twin.opts.turnAdoptionLifecycle?.onDispatchWaiting?.();
                    }
                    // The logical owner already holds this message's ordering.
                    // Let later input reach the active turn while its twin waits.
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
              const combineText = (messages: SlackMessageEvent[]) =>
                messages.length === 1
                  ? (messages[0]?.text ?? "")
                  : messages
                      .map((message) =>
                        resolveSlackMessageText(message, { preserveMessageTextWhitespace: true }),
                      )
                      .filter(Boolean)
                      .join("\n");
              const combinedText = combineText(surviving.map((entry) => entry.message));
              const combinedMentioned = surviving.some((entry) => Boolean(entry.opts.wasMentioned));
              const syntheticMessage = {
                ...last.message,
                text: combinedText,
                blocks: surviving.length === 1 ? last.message.blocks : undefined,
                attachments:
                  surviving.length === 1
                    ? last.message.attachments
                    : surviving.flatMap(({ message }) => message.attachments ?? []),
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
              const batch =
                entries.length > 1
                  ? fanInChannelIngressLifecycles(entries.map((entry) => entry.buffered?.lifecycle))
                      .lifecycle
                  : undefined;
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
                    // The gate already produced a sender-visible notice. Commit the
                    // logical claim so a later message/app_mention twin cannot repeat it.
                    await commitClaims();
                    return false;
                  }
                  // Gated before dispatch: release so the surviving twin can run the
                  // same gate; nothing visible was produced, so no duplicate risk.
                  releaseClaims();
                  return true;
                }
                if (batch) {
                  // The last physical row owns the buffering fence, even if its logical
                  // message was a twin. Never queue batch members behind each other.
                  await entries
                    .at(-1)
                    ?.opts.turnAdoptionLifecycle?.onSessionRouted?.(
                      prepared.route.sessionKey,
                      batch.onAdoptionFinalizing,
                    );
                } else {
                  await lastLifecycle?.onSessionRouted?.(prepared.route.sessionKey);
                }
                admissionLifecycle.abortSignal.throwIfAborted();
                const deferredHeartbeatIntervals = [
                  turnAdoptionLifecycle?.deferredHeartbeatIntervalMs,
                  admissionLifecycle.deferredHeartbeatIntervalMs,
                ].filter(
                  (interval): interval is number =>
                    interval !== undefined && Number.isFinite(interval) && interval > 0,
                );
                // Commit at adoption (durable turn ownership), release on abandonment;
                // deferred turns hand settlement to the reply lane with the claim held.
                const renderMessageBody = prepared.renderMessageBody;
                let queuedPrimaryText = resolveSlackMessageText(syntheticMessage) ?? "";
                let queuedBody = prepared.ctxPayload.agentText;
                prepared.turnAdoptionLifecycle = {
                  ...turnAdoptionLifecycle,
                  admission: "exclusive",
                  abortSignal: turnAdoptionLifecycle?.abortSignal ?? admissionLifecycle.abortSignal,
                  prepareQueuedInput:
                    prepared.isDirectMessage &&
                    lastOpts.source !== "block_action" &&
                    renderMessageBody
                      ? async (input) => {
                          const preparationAbort = new AbortController();
                          const abortSignal = AbortSignal.any([
                            input.abortSignal,
                            preparationAbort.signal,
                          ]);
                          try {
                            return await raceWithTimeout(
                              async () => {
                                abortSignal.throwIfAborted();
                                const { readSlackMessages } = await import("../actions.js");
                                const { renderSlackMessageText } =
                                  await import("./message-handler/prepare-content.js");
                                const messages: SlackMessageEvent[] = [];
                                for (const { message, opts } of surviving) {
                                  abortSignal.throwIfAborted();
                                  if (!message.ts) {
                                    messages.push(message);
                                    continue;
                                  }
                                  const result = await readSlackMessages(message.channel, {
                                    messageId: message.ts,
                                    threadId:
                                      message.thread_ts !== message.ts
                                        ? message.thread_ts
                                        : undefined,
                                    accountId: ctx.accountId,
                                    token: runtimeContext.botToken,
                                    client: opts.eventScope?.client ?? runtimeContext.app.client,
                                  });
                                  abortSignal.throwIfAborted();
                                  const current = result.messages[0];
                                  if (!current) {
                                    throw new Error("Slack queued message is no longer available");
                                  }
                                  messages.push({
                                    ...message,
                                    text: resolveSlackMessageText(current, {
                                      preserveMessageTextWhitespace: true,
                                    }),
                                    blocks: undefined,
                                    attachments: undefined,
                                  });
                                }
                                const latest =
                                  resolveSlackMessageText({
                                    ...syntheticMessage,
                                    text: combineText(messages),
                                    blocks: undefined,
                                    attachments: undefined,
                                  }) ?? "";
                                if (latest === queuedPrimaryText) {
                                  return undefined;
                                }
                                const resolveUserName = (userId: string) => {
                                  abortSignal.throwIfAborted();
                                  return runtimeContext.resolveUserName(
                                    userId,
                                    lastOpts.eventScope,
                                  );
                                };
                                const originalText = (
                                  await renderSlackMessageText(queuedPrimaryText, resolveUserName)
                                ).replace(/\r\n?/g, "\n");
                                const latestText = (
                                  await renderSlackMessageText(latest, resolveUserName)
                                ).replace(/\r\n?/g, "\n");
                                const originalBody = queuedBody;
                                if (!originalBody) {
                                  throw new Error("Slack queued message has no prepared body");
                                }
                                const updatedBody = (
                                  await renderMessageBody(latest, abortSignal)
                                ).replace(/\r\n?/g, "\n");
                                abortSignal.throwIfAborted();
                                if (updatedBody === originalBody) {
                                  return undefined;
                                }
                                const replaceBody = (text: string) => {
                                  if (text.includes(originalBody)) {
                                    return text.replace(originalBody, () => updatedBody);
                                  }
                                  const index = text.indexOf(originalText);
                                  if (
                                    !originalText ||
                                    index < 0 ||
                                    index !== text.lastIndexOf(originalText)
                                  ) {
                                    throw new Error(
                                      "Slack queued message text could not be refreshed",
                                    );
                                  }
                                  return text.replace(originalText, () => latestText);
                                };
                                const refreshed = {
                                  prompt: replaceBody(input.prompt),
                                  transcriptPrompt:
                                    input.transcriptPrompt === undefined
                                      ? undefined
                                      : replaceBody(input.transcriptPrompt),
                                };
                                queuedPrimaryText = latest;
                                queuedBody = updatedBody;
                                return refreshed;
                              },
                              QUEUED_MESSAGE_REFRESH_TIMEOUT_MS,
                              () => {
                                throw new Error("Slack queued message refresh timed out");
                              },
                              { signal: abortSignal },
                            );
                          } finally {
                            preparationAbort.abort();
                          }
                        }
                      : undefined,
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
                    // Slack has no owner-local teardown gated on core claim release.
                    void turnAdoptionLifecycle?.onAbandoned();
                    void admissionLifecycle.onAbandoned();
                  },
                  onDropped: turnAdoptionLifecycle?.onDropped
                    ? async (reason) => {
                        settlementHandedOff = true;
                        // A policy discard is terminal for both the durable ingress
                        // source and Slack's logical message/app_mention twin guard.
                        // Commit the latter only after the durable settlement succeeds;
                        // a failed settlement must be eligible for retry.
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
                  // Dispatch finished without adoption or deferral (skip/no-reply):
                  // deliberate terminal handling, release for gate-idempotent twins.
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
              // The twin released its claim. Re-enter FIFO admission immediately;
              // core already owns retries for session initialization failures.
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
      }),
    onError: (err) => {
      ctx.runtime.error?.(`slack inbound debounce flush failed: ${formatErrorMessage(err)}`);
    },
  });
  // Keep cache and in-flight lookups with Bolt's client; replaced clients start fresh.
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
    // Record Slack's explicit type before thread-resolution awaits.
    // Relay and native events can overlap; a following typeless bot event must see it.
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
      // Capture the active turn before debounce: it can finish before this reply flushes.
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
    // Pending-key tracking and enqueue must agree even if flushing another key awaits.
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
