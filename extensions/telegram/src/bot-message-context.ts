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
import { runAuthorizedTelegramRequest } from "./account-throttler.js";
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
import { isSafeToRetrySendError, isTelegramClientRejection } from "./network-errors.js";
import { findTelegramRequestAuthorityError } from "./request-authority.js";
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
  abortSignal,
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
  const ackReaction = resolveAckReaction(cfg, route.agentId, {
    channel: "telegram",
    accountId: account.accountId,
  });
  const ackReactionEmoji = ackReaction ? resolveTelegramReactionEmoji(ackReaction) : undefined;
  const statusReactionsConfig = cfg.messages?.statusReactions;
  const assertAuthorized = abortSignal ? () => abortSignal.throwIfAborted() : undefined;
  let statusReactionSetup: {
    emojis: ReturnType<typeof resolveTelegramStatusReactionEmojis>;
    variantsByEmoji: Map<string, string[]>;
  } | null = null;
  const ensureStatusReactionSetup = () => {
    if (!statusReactionSetup) {
      const emojis = resolveTelegramStatusReactionEmojis(ackReaction);
      statusReactionSetup = {
        emojis,
        variantsByEmoji: buildTelegramStatusReactionVariants(emojis),
      };
    }
    return statusReactionSetup;
  };
  let allowedStatusReactionEmojisPromise: Promise<Set<TelegramReactionEmoji> | null> | null = null;
  const sendStatusReaction = async (
    emoji: string,
    requestOptions?: {
      signal?: AbortSignal;
      abortBeforeWriteSignal?: AbortSignal;
      onAmbiguousAttempt?: () => void;
    },
  ): Promise<boolean> => {
    const signal = requestOptions?.signal;
    const assertLookupSignal =
      signal || requestOptions?.abortBeforeWriteSignal
        ? () => {
            signal?.throwIfAborted();
            requestOptions?.abortBeforeWriteSignal?.throwIfAborted();
          }
        : undefined;
    if (signal?.aborted || requestOptions?.abortBeforeWriteSignal?.aborted) {
      return false;
    }
    const { variantsByEmoji } = ensureStatusReactionSetup();
    if (!allowedStatusReactionEmojisPromise) {
      const lookupPromise: Promise<Set<TelegramReactionEmoji> | null> =
        runAuthorizedTelegramRequest(assertLookupSignal, () =>
          resolveTelegramAllowedReactions({
            chat: msg.chat,
            chatId,
            getChat: (id) => (signal ? bot.api.getChat(id, signal) : bot.api.getChat(id)),
          }),
        )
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
            if (signal?.aborted || requestOptions?.abortBeforeWriteSignal?.aborted) {
              if (allowedStatusReactionEmojisPromise === lookupPromise) {
                allowedStatusReactionEmojisPromise = null;
              }
            } else {
              logVerbose(
                `telegram status-reaction available_reactions lookup failed for chat ${chatId}: ${String(err)}`,
              );
            }
            return null;
          });
      allowedStatusReactionEmojisPromise = lookupPromise;
    }
    const allowedStatusReactionEmojis = await allowedStatusReactionEmojisPromise;
    if (signal?.aborted || requestOptions?.abortBeforeWriteSignal?.aborted) {
      return false;
    }
    const resolvedEmoji = resolveTelegramReactionVariant({
      requestedEmoji: emoji,
      variantsByRequestedEmoji: variantsByEmoji,
      allowedEmojiReactions: allowedStatusReactionEmojis,
    });
    if (!resolvedEmoji) {
      return false;
    }
    if (signal?.aborted || requestOptions?.abortBeforeWriteSignal?.aborted) {
      return false;
    }
    let hasAdmissionRejection = false;
    let admissionRejection: unknown;
    const assertBeforeWrite =
      signal || requestOptions?.abortBeforeWriteSignal
        ? () => {
            try {
              signal?.throwIfAborted();
              requestOptions?.abortBeforeWriteSignal?.throwIfAborted();
            } catch (err) {
              hasAdmissionRejection = true;
              admissionRejection = err;
              throw err;
            }
          }
        : undefined;
    try {
      await runAuthorizedTelegramRequest(
        assertBeforeWrite,
        () =>
          signal
            ? bot.api.setMessageReaction(
                chatId,
                msg.message_id,
                [{ type: "emoji", emoji: resolvedEmoji }],
                undefined,
                signal,
              )
            : bot.api.setMessageReaction(chatId, msg.message_id, [
                { type: "emoji", emoji: resolvedEmoji },
              ]),
        { onAmbiguousAttempt: requestOptions?.onAmbiguousAttempt },
      );
    } catch (err) {
      if (hasAdmissionRejection) {
        const authorityError = findTelegramRequestAuthorityError(err);
        if (err === admissionRejection || authorityError?.originalError === admissionRejection) {
          return false;
        }
      }
      throw err;
    }
    return true;
  };
  let plainAckPromise: Promise<boolean> | null = null;
  let plainAckSettled: boolean | null = null;
  let loggedUnsupportedPlainAck = false;
  const runPlainAckAttempt = (
    emoji: TelegramReactionEmoji,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    if (!msg.message_id || signal?.aborted || abortSignal?.aborted) {
      return Promise.resolve(false);
    }
    plainAckSettled = null;
    const assertSignal = signal
      ? () => {
          signal.throwIfAborted();
          assertAuthorized?.();
        }
      : assertAuthorized;
    const attempt = withTelegramApiErrorLogging({
      operation: "setMessageReaction",
      fn: () =>
        runAuthorizedTelegramRequest(assertSignal, () =>
          signal
            ? bot.api.setMessageReaction(
                chatId,
                msg.message_id,
                [{ type: "emoji", emoji }],
                undefined,
                signal,
              )
            : bot.api.setMessageReaction(chatId, msg.message_id, [{ type: "emoji", emoji }]),
        ),
    }).then(
      () => {
        plainAckSettled = true;
        return true;
      },
      (err: unknown) => {
        plainAckSettled = false;
        if (!abortSignal?.aborted) {
          logVerbose(`telegram react failed for chat ${chatId}: ${String(err)}`);
        }
        return false;
      },
    );
    plainAckPromise = attempt;
    return attempt;
  };
  const sendPlainAckReaction = (requestOptions?: {
    retryOnFailure?: boolean;
    signal?: AbortSignal;
  }): Promise<boolean> | null => {
    if (!msg.message_id || abortSignal?.aborted) {
      return null;
    }
    if (!ackReactionEmoji) {
      if (!loggedUnsupportedPlainAck) {
        loggedUnsupportedPlainAck = true;
        logVerbose(
          `telegram ack reaction skipped for chat ${chatId}: unsupported reaction emoji "${ackReaction}"`,
        );
      }
      return null;
    }
    if (plainAckPromise) {
      if (plainAckSettled === true) {
        return plainAckPromise;
      }
      if (plainAckSettled === false) {
        return runPlainAckAttempt(ackReactionEmoji, requestOptions?.signal);
      }
      if (requestOptions?.retryOnFailure) {
        return plainAckPromise.then((delivered) => {
          if (delivered || abortSignal?.aborted) {
            return delivered;
          }
          return runPlainAckAttempt(ackReactionEmoji, requestOptions.signal);
        });
      }
      return plainAckPromise;
    }
    return runPlainAckAttempt(ackReactionEmoji, requestOptions?.signal);
  };
  let earlyStatusAckPromise: Promise<boolean> | null = null;
  let earlyStatusAckSettled: boolean | null = null;
  let earlyStatusConsumed = false;
  let displayedPostContextStatus = false;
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
      ? () => {
          if (abortSignal?.aborted || !msg.message_id) {
            return;
          }
          const shouldSendEarlyAck = Boolean(
            ackReaction &&
            shouldAckReactionGate({
              scope: ackReactionScope,
              inboundEventKind: "user_request",
              isDirect: true,
              isGroup: false,
              isMentionableGroup: false,
              canDetectMention: false,
              effectiveWasMentioned: false,
              shouldBypassMention: false,
            }),
          );
          if (!shouldSendEarlyAck) {
            return;
          }
          if (statusReactionsConfig?.enabled === true) {
            const { emojis } = ensureStatusReactionSetup();
            earlyStatusAckPromise = sendStatusReaction(emojis.queued, { signal: abortSignal }).then(
              (delivered) => {
                earlyStatusAckSettled = delivered;
                return delivered;
              },
              (err: unknown) => {
                earlyStatusAckSettled = false;
                if (!abortSignal?.aborted) {
                  logVerbose(`telegram status-reaction error for chat ${chatId}: ${String(err)}`);
                }
                return false;
              },
            );
            return;
          }
          sendPlainAckReaction({ signal: abortSignal });
        }
      : undefined,
    logger,
  });
  if (!bodyResult || abortSignal?.aborted) {
    return null;
  }

  if (bindingMode.kind === "configured") {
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
      return null;
    }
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
  if (abortSignal?.aborted) {
    return null;
  }
  const shouldSendAckReaction = Boolean(
    ackReaction &&
    shouldAckReactionGate({
      scope: ackReactionScope,
      inboundEventKind: ctxPayload.InboundEventKind,
      isDirect: !isGroup,
      isGroup,
      isMentionableGroup: isGroup,
      canDetectMention: bodyResult.canDetectMention,
      effectiveWasMentioned: bodyResult.effectiveWasMentioned,
      shouldBypassMention: bodyResult.shouldBypassMention,
    }),
  );
  const statusReactionsEnabled =
    ctxPayload.InboundEventKind !== "room_event" &&
    statusReactionsConfig?.enabled === true &&
    shouldSendAckReaction;
  const statusReactionSetupForController =
    statusReactionsEnabled && msg.message_id ? ensureStatusReactionSetup() : null;
  const statusReactionController:
    | (TelegramStatusReactionController & { adoptInitial?: () => void })
    | null =
    statusReactionSetupForController && msg.message_id
      ? (
          runtime?.createStatusReactionController ??
          (await loadTelegramMessageContextRuntime()).createStatusReactionController
        )({
          enabled: true,
          adapter: {
            setReaction: async (emoji) => {
              const isQueuedEmoji = emoji === statusReactionSetupForController.emojis.queued;
              const isRestoreEmoji = emoji === ackReaction;
              if (earlyStatusAckPromise && !earlyStatusConsumed) {
                const delivered = await earlyStatusAckPromise;
                earlyStatusConsumed = true;
                if (delivered && isQueuedEmoji) {
                  return;
                }
                if (abortSignal?.aborted && isQueuedEmoji) {
                  return;
                }
              }
              const allowAfterAbort = isRestoreEmoji && displayedPostContextStatus;
              if (abortSignal?.aborted && !allowAfterAbort) {
                return;
              }
              const isActivityEmoji = !isQueuedEmoji && !isRestoreEmoji;
              let hadAmbiguousAttempt = false;
              let sent: boolean;
              try {
                sent = await sendStatusReaction(emoji, {
                  abortBeforeWriteSignal: allowAfterAbort ? undefined : abortSignal,
                  onAmbiguousAttempt: isActivityEmoji
                    ? () => {
                        hadAmbiguousAttempt = true;
                        displayedPostContextStatus = true;
                      }
                    : undefined,
                });
              } catch (err) {
                const definitelyRejected =
                  !hadAmbiguousAttempt &&
                  (isSafeToRetrySendError(err) || isTelegramClientRejection(err));
                if (isActivityEmoji && !definitelyRejected) {
                  displayedPostContextStatus = true;
                  logVerbose(`telegram status-reaction error for chat ${chatId}: ${String(err)}`);
                  return;
                }
                throw err;
              }
              if (sent && isActivityEmoji) {
                displayedPostContextStatus = true;
              } else if (sent && isRestoreEmoji) {
                displayedPostContextStatus = false;
              } else if (!sent && hadAmbiguousAttempt && isActivityEmoji) {
                displayedPostContextStatus = true;
              }
            },
          },
          initialEmoji: ackReaction,
          emojis: statusReactionSetupForController.emojis,
          onError: (err) => {
            logVerbose(`telegram status-reaction error for chat ${chatId}: ${String(err)}`);
          },
        })
      : null;
  let ackReactionPromise: Promise<boolean> | null = null;
  if (statusReactionController) {
    if (earlyStatusAckPromise && earlyStatusAckSettled === true) {
      earlyStatusConsumed = true;
      statusReactionController.adoptInitial?.();
      ackReactionPromise = earlyStatusAckPromise;
    } else if (earlyStatusAckPromise && earlyStatusAckSettled === null) {
      ackReactionPromise = earlyStatusAckPromise;
      void statusReactionController.setQueued();
    } else {
      ackReactionPromise = Promise.resolve(statusReactionController.setQueued()).then(
        () => true,
        () => false,
      );
    }
  } else if (earlyStatusAckPromise) {
    ackReactionPromise = earlyStatusAckPromise;
  } else if (shouldSendAckReaction && msg.message_id) {
    ackReactionPromise = sendPlainAckReaction({ retryOnFailure: true });
  }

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
