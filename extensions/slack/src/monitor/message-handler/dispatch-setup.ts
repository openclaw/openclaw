import {
  createStatusReactionController,
  logAckFailure,
  logTypingFailure,
  type StatusReactionAdapter,
} from "openclaw/plugin-sdk/channel-feedback";
import {
  createChannelMessageReplyPipeline,
  resolveAgentOutboundIdentity,
  resolveChannelMessageSourceReplyDeliveryMode,
  resolveChannelStreamingBlockEnabled,
} from "openclaw/plugin-sdk/channel-outbound";
import { getGlobalHookRunner } from "openclaw/plugin-sdk/plugin-runtime";
import { danger, logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { reactSlackMessage, removeSlackReaction } from "../../actions.js";
import { formatSlackError } from "../../errors.js";
import { hasSlackMessageIdentity } from "../../post-message-identity.js";
import { resolveSlackStreamingConfig } from "../../stream-mode.js";
import { resolveSlackThreadContext } from "../../threading.js";
import { createSlackReplyDeliveryPlan, sanitizeSlackMonitorReplyPayload } from "../replies.js";
import {
  isSlackStreamingEnabled,
  resolveSlackNativeProgressTaskCards,
  resolveSlackProgressStyle,
} from "./dispatch-helpers.js";
import type { PreparedSlackMessage } from "./types.js";

export async function createSlackDispatchSetup(prepared: PreparedSlackMessage) {
  const { ctx, account, message, route } = prepared;
  const slackClient = prepared.eventScope?.client ?? ctx.app.client;
  const slackClientOptions = {
    ...ctx.app.webClientOptions,
    ...(prepared.eventScope ? { teamId: prepared.eventScope.teamId } : {}),
  };
  const slackStreamFallbackTeamId = prepared.eventScope?.teamId ?? ctx.teamId;
  const cfg = ctx.cfg;
  const runtime = ctx.runtime;

  const outboundIdentity = resolveAgentOutboundIdentity(cfg, route.agentId);
  const slackIdentity = outboundIdentity
    ? {
        username: outboundIdentity.name,
        iconUrl: outboundIdentity.avatarUrl,
        iconEmoji: outboundIdentity.emoji,
      }
    : prepared.relayIdentity;

  const { forcedReplyThreadTs, replyToMode: replyDeliveryMode } = prepared;
  const threadContext = resolveSlackThreadContext({ message, replyToMode: replyDeliveryMode });
  const statusThreadTs = forcedReplyThreadTs ?? threadContext.messageThreadId;
  const isThreadReply = threadContext.isThreadReply;
  const sourceReplyDeliveryMode = resolveChannelMessageSourceReplyDeliveryMode({
    cfg,
    ctx: prepared.ctxPayload,
  });
  const sourceRepliesAreToolOnly = sourceReplyDeliveryMode === "message_tool_only";
  const suppressRoomEventTyping = prepared.ctxPayload.InboundEventKind === "room_event";

  const messageSentHookTarget =
    prepared.ctxPayload.OriginatingTo ?? prepared.ctxPayload.To ?? prepared.replyTarget;
  const messageSentHookContext = {
    sessionKeyForInternalHooks: prepared.ctxPayload.SessionKey ?? route.sessionKey,
    isGroup: prepared.isRoomish,
    groupId: prepared.isRoomish ? message.channel : undefined,
  };
  const reactionMessageTs = prepared.ackReactionMessageTs;
  const messageTs = message.ts ?? message.event_ts;
  const incomingThreadTs = message.thread_ts;
  let didSetStatus = false;
  let statusWasSet = false;
  let didAddTypingReaction = false;
  const statusReactionsEnabled =
    prepared.ctxPayload.InboundEventKind !== "room_event" &&
    Boolean(prepared.ackReactionPromise) &&
    Boolean(reactionMessageTs) &&
    cfg.messages?.statusReactions?.enabled === true;
  const updateReaction = (send: typeof reactSlackMessage, targetTs: string, emoji: string) =>
    send(message.channel, targetTs, emoji, { token: ctx.botToken, client: slackClient });
  const shownStatusEmojis = new Set<string>();
  const slackStatusAdapter: StatusReactionAdapter = {
    setReaction: async (emoji) => {
      await updateReaction(reactSlackMessage, reactionMessageTs ?? "", emoji);
      shownStatusEmojis.add(emoji);
    },
    removeReaction: async (emoji) => {
      await updateReaction(removeSlackReaction, reactionMessageTs ?? "", emoji);
      shownStatusEmojis.delete(emoji);
    },
  };
  const statusReactions = createStatusReactionController({
    enabled: statusReactionsEnabled,
    adapter: slackStatusAdapter,
    initialEmoji: prepared.ackReactionValue || "eyes",
    presentation: "acknowledgement",
    onError: (err) => {
      logAckFailure({
        log: logVerbose,
        channel: "slack",
        target: `${message.channel}/${message.ts}`,
        error: err,
      });
    },
  });

  if (statusReactionsEnabled) {
    void statusReactions.setQueued();
  }

  const showJoinedReaction = async () => {
    if (
      !reactionMessageTs ||
      !prepared.ackReactionValue ||
      (cfg.messages?.ackReactionScope ?? "group-mentions") !== "group-mentions" ||
      (statusReactionsEnabled ? shownStatusEmojis.size > 0 : await prepared.ackReactionPromise)
    ) {
      return;
    }
    await updateReaction(reactSlackMessage, reactionMessageTs, "👍").catch(() => {
      logVerbose("slack: joined reaction failed");
    });
  };

  const hasRepliedRef = { value: false };
  const replyPlan = createSlackReplyDeliveryPlan({
    replyToMode: replyDeliveryMode,
    incomingThreadTs: forcedReplyThreadTs ?? incomingThreadTs,
    messageTs,
    hasRepliedRef,
    isThreadReply: Boolean(forcedReplyThreadTs) || isThreadReply,
  });

  const slackStreaming = resolveSlackStreamingConfig({ streaming: account.config.streaming });
  const streamThreadHint = forcedReplyThreadTs ?? replyPlan.peekThreadTs();
  const slackProgressStyle = resolveSlackProgressStyle(account.config, Boolean(streamThreadHint));
  const quietProgress = slackStreaming.mode === "progress" && slackProgressStyle === "none";

  const typingTarget = statusThreadTs ? `${message.channel}/${statusThreadTs}` : message.channel;
  const typingReaction =
    quietProgress && account.config.typingReaction === undefined
      ? "hourglass_flowing_sand"
      : ctx.typingReaction;
  const threadStatusGate = { hasVisibleOutput: () => false };
  const onTypingError = (action: "start" | "stop", error: unknown) => {
    logTypingFailure({
      log: (messageValue) => runtime.error?.(danger(messageValue)),
      channel: "slack",
      action,
      target: typingTarget,
      error,
    });
  };
  const { onModelSelected, ...replyPipeline } = createChannelMessageReplyPipeline({
    cfg,
    agentId: route.agentId,
    channel: "slack",
    accountId: route.accountId,
    transformReplyPayload: sanitizeSlackMonitorReplyPayload,
    typing: {
      start: async () => {
        if (!didSetStatus && !threadStatusGate.hasVisibleOutput()) {
          didSetStatus = true;
          statusWasSet = await ctx.setSlackSessionStatus({
            channelId: message.channel,
            threadTs: statusThreadTs,
            status: "processing",
            // Let Slack own visible titles for channel threads so generated channel display names
            // or ThreadLabel never overwrite Slack's per-thread title in Agent sessions.
            ...(prepared.ctxPayload.ChatType === "channel"
              ? {}
              : { title: prepared.sessionDisplayName ?? prepared.ctxPayload.ThreadLabel }),
            eventScope: prepared.eventScope,
          });
        }
        if (typingReaction && message.ts) {
          didAddTypingReaction = true;
          await updateReaction(reactSlackMessage, message.ts, typingReaction).catch(
            (err: unknown) => {
              logVerbose(`slack send: typing reaction failed: ${formatSlackError(err)}`);
            },
          );
        }
      },
      stop: async () => {
        if (didSetStatus) {
          didSetStatus = false;
          const reportFailure = statusWasSet;
          statusWasSet = false;
          const restored = await ctx.setSlackSessionStatus({
            channelId: message.channel,
            threadTs: statusThreadTs,
            status: "active",
            eventScope: prepared.eventScope,
          });
          if (reportFailure && !restored) {
            runtime.error?.(
              "Slack session status could not return to active after processing. " +
                "Enable verbose logging to inspect the Slack API failure.",
            );
          }
        }
        if (didAddTypingReaction && typingReaction && message.ts) {
          didAddTypingReaction = false;
          await updateReaction(removeSlackReaction, message.ts, typingReaction).catch(
            (err: unknown) => {
              logVerbose(`slack send: typing reaction removal failed: ${formatSlackError(err)}`);
            },
          );
        }
      },
      onStartError: (err) => onTypingError("start", err),
      onStopError: (err) => onTypingError("stop", err),
    },
  });

  const hookRunner = getGlobalHookRunner();
  const modifyingHooksRegistered =
    (hookRunner?.hasHooks("reply_payload_sending") ?? false) ||
    (hookRunner?.hasHooks("message_sending") ?? false);
  const allowPreHookProviderStreaming =
    !prepared.ctxPayload.GroupThread && !modifyingHooksRegistered;
  const previewStreamingEnabled =
    allowPreHookProviderStreaming &&
    !sourceRepliesAreToolOnly &&
    !quietProgress &&
    slackStreaming.mode !== "off";
  const hasSlackCustomIdentity = hasSlackMessageIdentity(slackIdentity);
  const streamingEnabled =
    !prepared.ctxPayload.GroupThread &&
    !sourceRepliesAreToolOnly &&
    (allowPreHookProviderStreaming || slackStreaming.mode !== "progress") &&
    isSlackStreamingEnabled({
      mode: slackStreaming.mode,
      nativeStreaming: slackStreaming.nativeStreaming,
      nativeProgressTaskCards: resolveSlackNativeProgressTaskCards(
        account.config,
        slackProgressStyle,
      ),
    });
  const useStreaming = streamingEnabled && Boolean(streamThreadHint);
  if (streamingEnabled && !streamThreadHint) {
    logVerbose("slack-stream: streaming disabled — no reply thread target available");
  }
  const shouldUseDraftStream = previewStreamingEnabled && !useStreaming;
  const blockStreamingEnabled = resolveChannelStreamingBlockEnabled(account.config);
  const disableBlockStreaming =
    sourceRepliesAreToolOnly || quietProgress || useStreaming || shouldUseDraftStream
      ? true
      : typeof blockStreamingEnabled === "boolean"
        ? !blockStreamingEnabled
        : undefined;

  return {
    prepared,
    slackClient,
    slackClientOptions,
    slackStreamFallbackTeamId,
    cfg,
    runtime,
    slackIdentity,
    statusThreadTs,
    isThreadReply,
    replyDeliveryMode,
    sourceReplyDeliveryMode,
    suppressRoomEventTyping,
    messageSentHookTarget,
    messageSentHookContext,
    statusReactionsEnabled,
    statusReactions,
    showJoinedReaction,
    hasRepliedRef,
    threadStatusGate,
    replyPlan,
    onModelSelected,
    replyPipeline,
    slackStreaming,
    slackProgressStyle,
    quietProgress,
    streamThreadHint,
    previewStreamingEnabled,
    hasSlackCustomIdentity,
    shouldUseDraftStream,
    disableBlockStreaming,
    useStreaming,
  };
}

export type SlackDispatchSetup = Awaited<ReturnType<typeof createSlackDispatchSetup>>;
