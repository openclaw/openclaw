import { firstDefined } from "openclaw/plugin-sdk/allow-from";
import {
  resolveAckReaction,
  shouldAckReaction as shouldAckReactionGate,
  type StatusReactionController,
} from "openclaw/plugin-sdk/channel-feedback";
import { logInboundDrop } from "openclaw/plugin-sdk/channel-inbound";
import { resolveBotThreadMentionPolicy } from "openclaw/plugin-sdk/channel-mention-gating";
import type {
  TelegramDirectConfig,
  TelegramGroupConfig,
} from "openclaw/plugin-sdk/config-contracts";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { normalizeAccountId } from "openclaw/plugin-sdk/routing";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import {
  expandTelegramAllowFromWithAccessGroups,
  resolveTelegramDmAllow,
} from "./access-groups.js";
import { resolveTelegramAccountOwnerAgentId } from "./account-owner.js";
import { resolveDefaultTelegramAccountId, resolveTelegramAccountConfig } from "./accounts.js";
import { withTelegramApiErrorLogging } from "./api-logging.js";
import { normalizeAllowFrom, resolveTelegramEffectiveDmPolicy } from "./bot-access.js";
import { resolveTelegramInboundBody } from "./bot-message-context.body.js";
import { buildTelegramInboundContextPayload } from "./bot-message-context.session.js";
import type {
  BuildTelegramMessageContextParams,
  TelegramMessageContextOptions,
} from "./bot-message-context.types.js";
import {
  buildTypingThreadParams,
  extractTelegramForumFlag,
  resolveTelegramForumFlag,
  usesTelegramDmTopics,
  resolveTelegramMessageThreadSpec,
  resolveTelegramThreadSpec,
} from "./bot/helpers.js";
import {
  applyTelegramTargetSession,
  hasTelegramDmThreadSession,
  resolveTelegramConversationRoute,
} from "./conversation-route.js";
import { enforceTelegramDmAccess } from "./dm-access.js";
import { isTelegramDmTopicMessage } from "./dm-topic-adopt.js";
import { resolveTelegramForumTopicMetadata } from "./forum-topic-metadata.js";
import { evaluateTelegramGroupBaseAccess } from "./group-access.js";
import { resolveTelegramNativeCommandAdmission } from "./ingress.js";
import {
  buildTelegramStatusReactionVariants,
  type TelegramReactionEmoji,
  resolveTelegramAllowedReactions,
  resolveTelegramReactionEmoji,
  resolveTelegramReactionVariant,
  resolveTelegramStatusReactionEmojis,
} from "./status-reaction-variants.js";
import { resolveTelegramDirectTopicNameCacheScope } from "./topic-name-cache.js";

export type {
  BuildTelegramMessageContextParams,
  TelegramMediaRef,
} from "./bot-message-context.types.js";

const loadTelegramMessageContextRuntime = createLazyRuntimeModule(
  () => import("./bot-message-context.runtime.js"),
);

type TelegramMessageContextPayload = Awaited<ReturnType<typeof buildTelegramInboundContextPayload>>;
type TelegramStatusReactionController = Omit<StatusReactionController, "clear">;

export type TelegramMessageContext = {
  cfg: BuildTelegramMessageContextParams["cfg"];
  ctxPayload: TelegramMessageContextPayload["ctxPayload"];
  turn: TelegramMessageContextPayload["turn"];
  primaryCtx: BuildTelegramMessageContextParams["primaryCtx"];
  msg: BuildTelegramMessageContextParams["primaryCtx"]["message"];
  chatId: BuildTelegramMessageContextParams["primaryCtx"]["message"]["chat"]["id"];
  isGroup: boolean;
  groupConfig?: ReturnType<
    BuildTelegramMessageContextParams["resolveTelegramGroupConfig"]
  >["groupConfig"];
  topicConfig?: ReturnType<
    BuildTelegramMessageContextParams["resolveTelegramGroupConfig"]
  >["topicConfig"];
  resolvedThreadId?: number;
  threadSpec: ReturnType<typeof resolveTelegramThreadSpec>;
  replyThreadId?: number;
  isForum: boolean;
  historyKey?: string;
  historyLimit: BuildTelegramMessageContextParams["historyLimit"];
  route: Awaited<ReturnType<typeof resolveTelegramConversationRoute>>["route"];
  skillFilter: TelegramMessageContextPayload["skillFilter"];
  sendTyping: () => Promise<void>;
  sendRecordVoice: () => Promise<void>;
  sendChatActionHandler: BuildTelegramMessageContextParams["sendChatActionHandler"];
  ackReactionPromise: Promise<boolean> | null;
  statusReactionController: TelegramStatusReactionController | null;
  accountId: string;
  pluginCommandDispatch?: TelegramMessageContextOptions["pluginCommandDispatch"];
};

export const buildTelegramMessageContext = async ({
  nativeCommandNames,
  primaryCtx,
  resolveDirectAvatar,
  allMedia,
  replyMedia = [],
  replyChain = [],
  promptContext = [],
  resolveSenderMedia,
  resolveBufferedReplyMedia,
  storeAllowFrom,
  options,
  bot,
  cfg,
  account,
  ownerAgentId,
  historyLimit,
  dmHistoryLimit,
  dmPolicy,
  allowFrom,
  groupAllowFrom,
  ackReactionScope,
  logger,
  resolveGroupActivation,
  resolveGroupRequireMention,
  resolveTelegramGroupConfig,
  runtime,
  sessionRuntime,
  upsertPairingRequest,
  sendChatActionHandler,
}: BuildTelegramMessageContextParams): Promise<TelegramMessageContext | null> => {
  const msg = primaryCtx.message;
  const chatId = msg.chat.id;
  const isGroup = msg.chat.type === "group" || msg.chat.type === "supergroup";
  const senderId = msg.from?.id ? String(msg.from.id) : "";
  const isDirectMessagesChat = msg.chat.is_direct_messages === true;
  const isForum = isDirectMessagesChat
    ? false
    : await resolveTelegramForumFlag({
        chatId,
        chatType: msg.chat.type,
        isGroup,
        isForum: extractTelegramForumFlag(msg.chat),
        isTopicMessage: msg.is_topic_message,
        getChat: (id) => bot.api.getChat(id),
      });
  const threadSpec = options?.threadSpec ?? resolveTelegramMessageThreadSpec(msg, isForum);
  const resolvedThreadId =
    threadSpec.scope === "forum" || threadSpec.scope === "direct-messages"
      ? threadSpec.id
      : undefined;
  const replyThreadId = threadSpec.id;
  const dmThreadId = threadSpec.scope === "dm" ? threadSpec.id : undefined;
  const resolveTopicMetadata = async (threadId: number, direct = false) => {
    const topicRuntime = sessionRuntime;
    let scope = topicRuntime.resolveStorePath(cfg.session?.store, {
      agentId:
        ownerAgentId?.trim() ||
        resolveTelegramAccountOwnerAgentId({ cfg, accountId: account.accountId }),
    });
    if (direct) {
      scope = resolveTelegramDirectTopicNameCacheScope(scope, account.accountId);
    }
    return resolveTelegramForumTopicMetadata({ msg, threadId, scope });
  };
  let topicName: string | undefined;
  let isBotOwnedThread = false;
  if (isForum && resolvedThreadId != null) {
    const topic = await resolveTopicMetadata(resolvedThreadId);
    topicName = topic.topicName;
    isBotOwnedThread = primaryCtx.me?.id !== undefined && topic.creatorUserId === primaryCtx.me.id;
  }

  const threadIdForConfig = resolvedThreadId ?? dmThreadId;
  const { groupConfig, topicConfig } = resolveTelegramGroupConfig(chatId, threadIdForConfig, cfg);
  const directConfig = !isGroup ? (groupConfig as TelegramDirectConfig | undefined) : undefined;
  const telegramGroupConfig = isGroup
    ? (groupConfig as TelegramGroupConfig | undefined)
    : undefined;
  const effectiveDmPolicy = resolveTelegramEffectiveDmPolicy({
    isGroup,
    groupConfig,
    dmPolicy,
  });
  const conversationRoute = await resolveTelegramConversationRoute({
    cfg,
    accountId: account.accountId,
    chatId,
    isGroup,
    threadSpec,
    senderId,
    topicAgentId: topicConfig?.agentId,
  });
  const { bindingMode } = conversationRoute;
  let { route } = conversationRoute;
  const isNamedAccountFallback =
    normalizeAccountId(route.accountId) !==
      normalizeAccountId(resolveDefaultTelegramAccountId(cfg)) && route.matchedBy === "default";
  const hasExplicitTopicRoute = isGroup && Boolean(topicConfig?.agentId?.trim());
  if (isNamedAccountFallback && isGroup && !hasExplicitTopicRoute) {
    logInboundDrop({
      log: logVerbose,
      channel: "telegram",
      reason: "non-default account requires explicit binding",
      target: route.accountId,
    });
    return null;
  }
  const groupAllowOverride = firstDefined(topicConfig?.allowFrom, groupConfig?.allowFrom);
  const dmAllow = await resolveTelegramDmAllow({
    cfg,
    groupAllowOverride,
    allowFrom,
    accountId: account.accountId,
    senderId,
    storeAllowFrom,
    dmPolicy: effectiveDmPolicy,
  });
  const expandedGroupAllowFrom = await expandTelegramAllowFromWithAccessGroups({
    cfg,
    allowFrom: groupAllowOverride ?? groupAllowFrom,
    accountId: account.accountId,
    senderId,
  });
  const effectiveGroupAllow = normalizeAllowFrom(expandedGroupAllowFrom);
  const hasGroupAllowOverride = groupAllowOverride !== undefined;
  const senderUsername = msg.from?.username ?? "";
  const nativeCommandAccess = await resolveTelegramNativeCommandAdmission({
    // A joined forward burst drops forward_origin; its originals still carry it.
    msg: options?.bufferedMessages?.find((m) => m.forward_origin) ?? msg,
    nativeCommandNames,
    botUsername: primaryCtx.me?.username,
    cfg,
    accountId: account.accountId,
    dmPolicy: effectiveDmPolicy,
    isGroup,
    chatId,
    senderId,
  });
  const commandAuthorizedByConfig = nativeCommandAccess?.authorizedByConfig ?? false;
  const baseAccess = evaluateTelegramGroupBaseAccess({
    groupConfig,
    topicConfig,
    hasGroupAllowOverride,
    effectiveGroupAllow,
    senderId,
    enforceAllowOverride: true,
    requireSenderForAllowOverride: false,
  });
  if (!baseAccess.allowed) {
    logVerbose(
      {
        "group-disabled": `Blocked telegram group ${chatId} (group disabled)`,
        "topic-disabled": `Blocked telegram topic ${chatId} (${resolvedThreadId ?? "unknown"}) (topic disabled)`,
        "group-override-unauthorized": isGroup
          ? `Blocked telegram group sender ${senderId || "unknown"} (group allowFrom override)`
          : `Blocked telegram DM sender ${senderId || "unknown"} (DM allowFrom override)`,
      }[baseAccess.reason],
    );
    return null;
  }

  if (!isGroup && directConfig?.requireTopic === true && dmThreadId == null) {
    logVerbose(`Blocked telegram DM ${chatId}: requireTopic=true but no topic present`);
    return null;
  }

  const sendChatAction = async (action: "typing" | "record_voice") => {
    if (threadSpec.scope === "direct-messages") {
      return;
    }
    await withTelegramApiErrorLogging({
      operation: "sendChatAction",
      fn: () =>
        sendChatActionHandler.sendChatAction(
          chatId,
          action,
          buildTypingThreadParams(replyThreadId),
        ),
    });
  };
  const sendTyping = () => sendChatAction("typing");

  const sendRecordVoice = async () => {
    try {
      await sendChatAction("record_voice");
    } catch (err) {
      logVerbose(`telegram record_voice cue failed for chat ${chatId}: ${String(err)}`);
    }
  };

  if (
    !commandAuthorizedByConfig &&
    !(await enforceTelegramDmAccess({
      isGroup,
      dmPolicy: effectiveDmPolicy,
      msg,
      chatId,
      effectiveDmAllow: dmAllow.effectiveAllow,
      accountId: account.accountId,
      bot,
      logger,
      upsertPairingRequest,
    }))
  ) {
    return null;
  }

  if (
    !isGroup &&
    threadSpec.scope === "dm" &&
    dmThreadId != null &&
    isTelegramDmTopicMessage(msg)
  ) {
    const topic = await resolveTopicMetadata(dmThreadId, true);
    topicName = topic.topicName;
  }

  const botHasTopicsEnabled = usesTelegramDmTopics(msg, primaryCtx.me);
  route = applyTelegramTargetSession({
    cfg,
    route,
    bindingMode,
    chatId,
    isGroup,
    senderId,
    dmThreadId,
    botHasTopicsEnabled,
  });
  const { sessionKey } = route;
  const activationOverride = await resolveGroupActivation({
    sessionKey,
    agentId: route.agentId,
    cfg,
  });
  const baseRequireMention = resolveGroupRequireMention(chatId, cfg);
  const configuredGroupRequireMention = firstDefined(
    topicConfig?.requireMention,
    activationOverride,
    telegramGroupConfig?.requireMention,
    baseRequireMention,
  );
  const requireMentionInBotThreads = firstDefined(
    topicConfig?.requireMentionInBotThreads,
    telegramGroupConfig?.requireMentionInBotThreads,
  );
  const { requireMention: groupRequireMention } = resolveBotThreadMentionPolicy({
    isBotOwnedThread,
    requireMentionInBotThreads,
    requireMention: Boolean(configuredGroupRequireMention),
  });
  const requireMention =
    isGroup && bindingMode.kind === "plugin-owned-runtime" ? false : groupRequireMention;

  const recordChannelActivity =
    runtime?.recordChannelActivity ??
    (await loadTelegramMessageContextRuntime()).recordChannelActivity;
  recordChannelActivity({
    channel: "telegram",
    accountId: account.accountId,
    direction: "inbound",
  });

  const inboundContext = {
    cfg,
    primaryCtx,
    msg,
    allMedia,
    isGroup,
    chatId,
    senderId,
    senderUsername,
    resolvedThreadId,
    threadSpec,
    effectiveGroupAllow,
    groupConfig,
    topicConfig,
    options,
  };
  let configuredBindingReadyPromise: Promise<boolean> | null = null;
  const ensureConfiguredBindingReady = () => {
    if (!configuredBindingReadyPromise) {
      configuredBindingReadyPromise = (async () => {
        if (bindingMode.kind !== "configured") {
          return true;
        }
        const ensureConfiguredBindingRouteReady =
          runtime?.ensureConfiguredBindingRouteReady ??
          (await loadTelegramMessageContextRuntime()).ensureConfiguredBindingRouteReady;
        const ensured = await ensureConfiguredBindingRouteReady({
          cfg,
          bindingResolution: bindingMode.binding,
        });
        if (!ensured.ok) {
          logVerbose(
            `telegram: configured ACP binding unavailable for ${bindingMode.binding.record.conversation.conversationId}: ${ensured.error}`,
          );
          logInboundDrop({
            log: logVerbose,
            channel: "telegram",
            reason: "configured ACP binding unavailable",
            target: bindingMode.binding.record.conversation.conversationId,
          });
          return false;
        }
        return true;
      })();
    }
    return configuredBindingReadyPromise;
  };
  let ackReactionStatePromise: Promise<{
    ackReactionPromise: Promise<boolean> | null;
    statusReactionController: TelegramStatusReactionController | null;
  }> | null = null;
  const startAckReaction = (params: {
    inboundEventKind: "user_request" | "room_event";
    canDetectMention: boolean;
    effectiveWasMentioned: boolean;
    shouldBypassMention?: boolean;
  }) => {
    if (!ackReactionStatePromise) {
      ackReactionStatePromise = (async () => {
        const ackReaction = resolveAckReaction(cfg, route.agentId, {
          channel: "telegram",
          accountId: account.accountId,
        });
        const ackReactionEmoji = ackReaction
          ? resolveTelegramReactionEmoji(ackReaction)
          : undefined;
        const shouldSendAckReaction = Boolean(
          ackReaction &&
          shouldAckReactionGate({
            scope: ackReactionScope,
            inboundEventKind: params.inboundEventKind,
            isDirect: !isGroup,
            isGroup,
            isMentionableGroup: isGroup,
            canDetectMention: params.canDetectMention,
            effectiveWasMentioned: params.effectiveWasMentioned,
            shouldBypassMention: params.shouldBypassMention,
          }),
        );
        const statusReactionsConfig = cfg.messages?.statusReactions;
        const statusReactionsEnabled =
          params.inboundEventKind !== "room_event" &&
          statusReactionsConfig?.enabled === true &&
          shouldSendAckReaction;
        const resolvedStatusReactionEmojis = statusReactionsEnabled
          ? resolveTelegramStatusReactionEmojis(ackReaction)
          : null;
        const statusReactionVariantsByEmoji = resolvedStatusReactionEmojis
          ? buildTelegramStatusReactionVariants(resolvedStatusReactionEmojis)
          : new Map<string, string[]>();
        let allowedStatusReactionEmojisPromise: Promise<Set<TelegramReactionEmoji> | null> | null =
          null;
        const statusReactionController: TelegramStatusReactionController | null =
          statusReactionsEnabled && resolvedStatusReactionEmojis && msg.message_id
            ? (
                runtime?.createStatusReactionController ??
                (await loadTelegramMessageContextRuntime()).createStatusReactionController
              )({
                enabled: true,
                adapter: {
                  setReaction: async (emoji: string) => {
                    if (!allowedStatusReactionEmojisPromise) {
                      allowedStatusReactionEmojisPromise = resolveTelegramAllowedReactions({
                        chat: msg.chat,
                        chatId,
                        getChat: (id) => bot.api.getChat(id),
                      })
                        .then((reactions) =>
                          reactions
                            ? new Set(
                                reactions.flatMap((reaction) =>
                                  reaction.type === "emoji" ? [reaction.emoji] : [],
                                ),
                              )
                            : null,
                        )
                        .catch((err: unknown) => {
                          logVerbose(
                            `telegram status-reaction available_reactions lookup failed for chat ${chatId}: ${String(err)}`,
                          );
                          return null;
                        });
                    }
                    const allowedStatusReactionEmojis = await allowedStatusReactionEmojisPromise;
                    const resolvedEmoji = resolveTelegramReactionVariant({
                      requestedEmoji: emoji,
                      variantsByRequestedEmoji: statusReactionVariantsByEmoji,
                      allowedEmojiReactions: allowedStatusReactionEmojis,
                    });
                    if (!resolvedEmoji) {
                      return;
                    }
                    await bot.api.setMessageReaction(chatId, msg.message_id, [
                      { type: "emoji", emoji: resolvedEmoji },
                    ]);
                  },
                },
                initialEmoji: ackReaction,
                emojis: resolvedStatusReactionEmojis,
                onError: (err) => {
                  logVerbose(`telegram status-reaction error for chat ${chatId}: ${String(err)}`);
                },
              })
            : null;
        if (
          !statusReactionController &&
          shouldSendAckReaction &&
          msg.message_id &&
          !ackReactionEmoji
        ) {
          logVerbose(
            `telegram ack reaction skipped for chat ${chatId}: unsupported reaction emoji "${ackReaction}"`,
          );
        }
        const ackReactionPromise: Promise<boolean> | null = statusReactionController
          ? Promise.resolve(statusReactionController.setQueued()).then(
              () => true,
              () => false,
            )
          : shouldSendAckReaction && msg.message_id && ackReactionEmoji
            ? withTelegramApiErrorLogging({
                operation: "setMessageReaction",
                fn: () =>
                  bot.api.setMessageReaction(chatId, msg.message_id, [
                    { type: "emoji", emoji: ackReactionEmoji },
                  ]),
              }).then(
                () => true,
                (err: unknown) => {
                  logVerbose(`telegram react failed for chat ${chatId}: ${String(err)}`);
                  return false;
                },
              )
            : null;
        return { ackReactionPromise, statusReactionController };
      })();
    }
    return ackReactionStatePromise;
  };
  const bodyResult = await resolveTelegramInboundBody({
    ...inboundContext,
    nativeCommandNames,
    accountId: account.accountId,
    routeAgentId: route.agentId,
    sessionKey,
    acpBinding: bindingMode.kind === "configured",
    effectiveDmAllow: dmAllow.effectiveAllow,
    providerMentionPatterns: resolveTelegramAccountConfig(cfg, account.accountId)?.mentionPatterns,
    requireMention,
    isBotOwnedThread,
    requireMentionInBotThreads,
    onBeforePreflightTranscription: !isGroup
      ? async () => {
          if (!(await ensureConfiguredBindingReady())) {
            return;
          }
          await startAckReaction({
            inboundEventKind: "user_request",
            canDetectMention: false,
            effectiveWasMentioned: false,
            shouldBypassMention: false,
          });
        }
      : undefined,
    logger,
  });
  if (!bodyResult) {
    return null;
  }

  if (!(await ensureConfiguredBindingReady())) {
    return null;
  }

  const senderMedia =
    isGroup && requireMention && bodyResult.effectiveWasMentioned && !bodyResult.commandSource
      ? await resolveSenderMedia?.()
      : undefined;
  const { ctxPayload, skillFilter, turn } = await buildTelegramInboundContextPayload({
    ...inboundContext,
    ...(senderMedia ? { allMedia: [...allMedia, ...senderMedia.media] } : {}),
    conversationAvatar: resolveDirectAvatar?.(primaryCtx, cfg),
    replyMedia,
    replyChain,
    resolveBufferedReplyMedia,
    promptContext: senderMedia?.promptContext ?? promptContext,
    isForum,
    dmThreadId,
    dmThreadHasOwnSession: hasTelegramDmThreadSession({
      bindingMode,
      dmThreadId,
      botHasTopicsEnabled,
    }),
    route,
    bodyResult,
    historyLimit,
    dmHistoryLimit,
    groupRequireMention,
    dmAllowFrom: dmAllow.allowFrom,
    topicName,
    sessionRuntime,
  });
  if (options?.cancelledQueuedCount) {
    ctxPayload.CommandCancelledQueuedCount = options.cancelledQueuedCount;
  }
  if (options?.directUserMessage && ctxPayload.InboundEventKind === "user_request") {
    const { markDirectChannelUserMessage } =
      await import("openclaw/plugin-sdk/session-transcript-runtime");
    markDirectChannelUserMessage(ctxPayload);
  }
  const { ackReactionPromise, statusReactionController } = await startAckReaction({
    inboundEventKind: ctxPayload.InboundEventKind,
    canDetectMention: bodyResult.canDetectMention,
    effectiveWasMentioned: bodyResult.effectiveWasMentioned,
    shouldBypassMention: bodyResult.shouldBypassMention,
  });

  return {
    cfg,
    ctxPayload,
    turn,
    primaryCtx,
    msg,
    chatId,
    isGroup,
    groupConfig,
    topicConfig,
    resolvedThreadId,
    threadSpec,
    replyThreadId,
    isForum,
    historyKey: bodyResult.historyKey ?? "",
    historyLimit,
    route,
    skillFilter,
    sendTyping,
    sendRecordVoice,
    sendChatActionHandler,
    ackReactionPromise,
    statusReactionController,
    accountId: account.accountId,
    ...(options?.pluginCommandDispatch
      ? { pluginCommandDispatch: options.pluginCommandDispatch }
      : {}),
  };
};
