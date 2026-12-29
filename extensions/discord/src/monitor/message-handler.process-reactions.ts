import { resolveAckReaction } from "openclaw/plugin-sdk/agent-runtime";
import {
  createStatusReactionController,
  logAckFailure,
  shouldAckReaction as shouldAckReactionGate,
  type StatusReactionAdapter,
} from "openclaw/plugin-sdk/channel-feedback";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { createDiscordRestClient, createDiscordRuntimeAccountContext } from "../client.js";
import type { trackAddedDiscordReaction } from "../internal/reaction-tracking.js";
import { reactMessageDiscord, removeReactionDiscord } from "../send.js";
import { normalizeReactionEmoji } from "../send.shared.js";
import type { DiscordMessagePreflightContext } from "./message-handler.preflight.types.js";

export function createDiscordMessageReactionRuntime(params: {
  ctx: DiscordMessagePreflightContext;
  sourceRepliesAreToolOnly: boolean;
  isRoomEvent: boolean;
}) {
  const { ctx } = params;
  const {
    cfg,
    accountId,
    token,
    ackReactionScope,
    message,
    messageChannelId,
    isGuildMessage,
    isDirectMessage,
    isGroupDm,
    canDetectMention,
    effectiveWasMentioned,
    shouldBypassMention,
    route,
  } = ctx;
  const ackReaction = resolveAckReaction(cfg, route.agentId, {
    channel: "discord",
    accountId,
  });
  const shouldSendAckReaction = Boolean(
    ackReaction &&
    shouldAckReactionGate({
      scope: ackReactionScope,
      inboundEventKind: ctx.inboundEventKind,
      isDirect: isDirectMessage,
      isGroup: isGuildMessage || isGroupDm,
      isMentionableGroup: isGuildMessage,
      canDetectMention,
      effectiveWasMentioned,
      shouldBypassMention,
    }),
  );
  const statusReactionsExplicitlyEnabled = cfg.messages?.statusReactions?.enabled === true;
  const statusReactionsEnabled =
    !params.isRoomEvent &&
    shouldSendAckReaction &&
    cfg.messages?.statusReactions?.enabled !== false &&
    (!params.sourceRepliesAreToolOnly || statusReactionsExplicitlyEnabled);
  const feedbackRest = createDiscordRestClient({ cfg, token, accountId }).rest;
  const deliveryRest = createDiscordRestClient({ cfg, token, accountId }).rest;
  const ackReactionContext = {
    rest: feedbackRest,
    ...createDiscordRuntimeAccountContext({ cfg, accountId }),
  };
  const sourceTarget = `${messageChannelId}/${message.id}`;
  let sourceHasReaction = false;
  const createReactionAdapter = (channelId: string, messageId: string): StatusReactionAdapter => ({
    setReaction: async (emoji) => {
      await reactMessageDiscord(channelId, messageId, emoji, ackReactionContext);
      sourceHasReaction ||= `${channelId}/${messageId}` === sourceTarget;
    },
    removeReaction: async (emoji) => {
      await removeReactionDiscord(channelId, messageId, emoji, ackReactionContext);
    },
  });
  const discordAdapter = createReactionAdapter(messageChannelId, message.id);
  let statusReactionTarget = sourceTarget;
  let statusReactionsActive = statusReactionsEnabled;
  const logReactionFailure = (target: string, error: unknown) =>
    logAckFailure({ log: logVerbose, channel: "discord", target, error });
  const createController = (
    enabled: boolean,
    adapter: Parameters<typeof createStatusReactionController>[0]["adapter"],
    initialEmoji: string,
  ) =>
    createStatusReactionController({
      enabled,
      adapter,
      initialEmoji,
      presentation: "acknowledgement",
      onError: (err) => logReactionFailure(statusReactionTarget, err),
    });
  let statusReactions = createController(statusReactionsEnabled, discordAdapter, ackReaction);

  let statusInitialEmoji = ackReaction;
  const bindTrackedReaction = (target: Parameters<typeof trackAddedDiscordReaction>[0]) => {
    if (
      params.sourceRepliesAreToolOnly ||
      cfg.messages?.statusReactions?.enabled === false ||
      target.accountId !== accountId
    ) {
      return;
    }
    const { channelId: trackedChannelId, messageId: trackedMessageId, emoji } = target;
    const nextTarget = `${trackedChannelId}/${trackedMessageId}`;
    sourceHasReaction ||= nextTarget === sourceTarget;
    if (
      statusReactionsActive &&
      statusReactionTarget === nextTarget &&
      normalizeReactionEmoji(statusInitialEmoji) === normalizeReactionEmoji(emoji)
    ) {
      statusReactions.adoptInitial();
      return;
    }
    statusReactionTarget = nextTarget;
    statusInitialEmoji = emoji;
    if (statusReactionsActive) {
      void statusReactions.clear();
    }
    statusReactions = createController(
      true,
      createReactionAdapter(trackedChannelId, trackedMessageId),
      emoji,
    );
    statusReactions.adoptInitial();
    statusReactionsActive = true;
  };

  let initialAckReactionQueued = false;
  let reactionsSettled = Promise.resolve();
  const queueInitialAckReactionAfterRecord = () => {
    if (initialAckReactionQueued) {
      return;
    }
    initialAckReactionQueued = true;
    if (statusReactionsEnabled) {
      void statusReactions.setQueued();
      return;
    }
    if (shouldSendAckReaction && ackReaction) {
      reactionsSettled = discordAdapter.setReaction(ackReaction).catch((err: unknown) => {
        logReactionFailure(sourceTarget, err);
      });
    }
  };

  const showJoinedReaction = async () => {
    if (
      params.isRoomEvent ||
      params.sourceRepliesAreToolOnly ||
      ackReactionScope !== "group-mentions" ||
      !ackReaction
    ) {
      return;
    }
    await reactionsSettled;
    if (sourceHasReaction) {
      return;
    }
    try {
      await discordAdapter.setReaction("👍");
    } catch (err) {
      logVerbose(`discord joined reaction failed target=${sourceTarget}: ${String(err)}`);
    }
  };

  const finish = async (result: {
    dispatchAborted: boolean;
    dispatchError: boolean;
    finalDeliveryFailed: boolean;
    joinedActiveRun: boolean;
  }) => {
    const failed = result.dispatchError || result.finalDeliveryFailed;
    if (statusReactionsActive) {
      if (!result.dispatchAborted) {
        if (failed) {
          await statusReactions.setError();
        } else {
          await statusReactions.setDone();
        }
      }
      reactionsSettled = statusReactions.restoreInitial();
    }
    if (result.joinedActiveRun && !result.dispatchAborted && !failed) {
      void showJoinedReaction();
    }
  };

  return {
    feedbackRest,
    deliveryRest,
    statusReactionsExplicitlyEnabled,
    statusReactionsEnabled,
    get controller() {
      return statusReactions;
    },
    bindTrackedReaction,
    queueInitialAckReactionAfterRecord,
    finish,
  };
}
