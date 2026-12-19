import type { Bot, Context } from "grammy";
import type {
  ChannelGroupPolicy,
  OpenClawConfig,
  TelegramAccountConfig,
} from "openclaw/plugin-sdk/config-contracts";
import { readChannelAllowFromStore } from "openclaw/plugin-sdk/conversation-runtime";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { readRuntimeConfig as getRuntimeConfig } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { logVerbose, type RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { resolveTelegramDmAllow } from "./access-groups.js";
import { resolveTelegramAccount } from "./accounts.js";
import { withTelegramApiErrorLogging } from "./api-logging.js";
import { resolveTelegramEffectiveDmPolicy } from "./bot-access.js";
import { resolveTelegramMessageTurnSettings } from "./bot-message.js";
import type { TelegramBotOptions } from "./bot.types.js";
import {
  buildTelegramThreadParams,
  extractTelegramForumFlag,
  resolveTelegramDmTopicMode,
  resolveTelegramForumFlag,
  resolveTelegramGroupAllowFromContext,
  resolveTelegramMessageThreadSpec,
} from "./bot/helpers.js";
import {
  inspectTelegramConversationRouteAsync,
  resolveTelegramTargetSession,
  touchTelegramConversationRoute,
} from "./conversation-route.js";
import {
  evaluateTelegramGroupBaseAccess,
  evaluateTelegramGroupPolicyAccess,
} from "./group-access.js";
import type { TelegramGroupConfigResolver } from "./group-config-helpers.js";
import {
  createTelegramIngressResolver,
  resolveTelegramCommandIngressAuthorization,
  telegramConversation,
} from "./ingress.js";
import { recordOutboundMessageForPromptContext } from "./outbound-message-context.js";
import { resolveTelegramRichMessages, resolveTelegramTableMode } from "./rich-messages-config.js";
import { getTelegramRuntime } from "./runtime.js";
import { isTelegramTopicBotCurrent } from "./token.js";
import { observeTelegramTopic } from "./topic-name-cache.js";

const loadTelegramNativeCommandDeliveryRuntime = createLazyRuntimeModule(
  () => import("./bot/delivery.js"),
);
const loadTelegramNativeCommandRuntime = createLazyRuntimeModule(async () => {
  const {
    ensureConfiguredBindingRouteReady,
    getAgentScopedMediaLocalRoots,
    getSessionEntryAsync,
    recordDeliveredCommandExchange,
    resolveChunkMode,
    resolveStorePath,
  } = await import("./bot-native-commands.runtime.js");
  return {
    ensureConfiguredBindingRouteReady,
    getAgentScopedMediaLocalRoots,
    getSessionEntryAsync,
    recordDeliveredCommandExchange,
    resolveChunkMode,
    resolveStorePath,
  };
});

type TelegramNativeCommandRuntime = Awaited<ReturnType<typeof loadTelegramNativeCommandRuntime>>;
type TelegramNativeCommandDeliveryRuntime = Awaited<
  ReturnType<typeof loadTelegramNativeCommandDeliveryRuntime>
>;
type DeliveryBaseOptions = Omit<
  Parameters<TelegramNativeCommandDeliveryRuntime["deliverReplies"]>[0],
  "replies" | "silent"
>;

export type TelegramCommandExecutorParams = {
  botUser: Context["me"];
  msg: NonNullable<Context["message"]>;
  rawText: string;
  bot: Bot;
  runtime: RuntimeEnv;
  accountId: string;
  mediaMaxBytes?: number;
  explicitBotUserId?: number;
  botApiEndpointId?: string;
  resolveGroupPolicy: (chatId: string | number, cfg: OpenClawConfig) => ChannelGroupPolicy;
  resolveTelegramGroupConfig: TelegramGroupConfigResolver;
  opts: Pick<
    TelegramBotOptions,
    | "token"
    | "ownerAgentId"
    | "botInfo"
    | "allowFrom"
    | "groupAllowFrom"
    | "replyToMode"
    | "accountAbortSignal"
  >;
};

type TelegramCommandAuthResult = NonNullable<
  Awaited<ReturnType<typeof resolveTelegramCommandAuth>>
>;

export type TelegramCommandDispatch = TelegramCommandExecutorParams &
  TelegramCommandAuthResult & {
    runtimeCfg: OpenClawConfig;
    runtimeTelegramCfg: TelegramAccountConfig;
    nativeCommandRuntime: TelegramNativeCommandRuntime;
    deliveryOptions: DeliveryBaseOptions;
    transcript: { storePath: string; sessionId?: string; authProfileId?: string };
    loadDeliveryRuntime: () => Promise<TelegramNativeCommandDeliveryRuntime>;
    recordDeliveredReply: (
      commandText: string,
      replyText: string,
      replyId: string,
    ) => Promise<void>;
  };

export async function resolveTelegramNativeCommandThreadContext(params: {
  msg: NonNullable<Context["message"]>;
  bot: Bot;
}) {
  const { msg, bot } = params;
  const chatId = msg.chat.id;
  const isGroup = msg.chat.type === "group" || msg.chat.type === "supergroup";
  const isForum =
    msg.chat.is_direct_messages === true
      ? false
      : await resolveTelegramForumFlag({
          chatId,
          chatType: msg.chat.type,
          isGroup,
          isForum: extractTelegramForumFlag(msg.chat),
          isTopicMessage: msg.is_topic_message,
          getChat: (id) => bot.api.getChat(id),
        });
  const threadSpec = resolveTelegramMessageThreadSpec(msg, isForum);
  return {
    chatId,
    isGroup,
    threadSpec,
    threadParams: buildTelegramThreadParams(threadSpec),
  };
}

async function resolveTelegramCommandAuth(params: {
  botUser: Context["me"];
  msg: NonNullable<Context["message"]>;
  bot: Bot;
  cfg: OpenClawConfig;
  accountId: string;
  telegramCfg: TelegramAccountConfig;
  explicitBotUserId?: number;
  botApiEndpointId?: string;
  allowFrom?: Array<string | number>;
  groupAllowFrom?: Array<string | number>;
  resolveGroupPolicy: TelegramCommandExecutorParams["resolveGroupPolicy"];
  resolveTelegramGroupConfig: TelegramCommandExecutorParams["resolveTelegramGroupConfig"];
  requireAuth: boolean;
}) {
  const { msg, bot, cfg, accountId, telegramCfg, requireAuth } = params;
  const { chatId, isGroup, threadSpec, threadParams } =
    await resolveTelegramNativeCommandThreadContext({ msg, bot });
  const senderId = msg.from?.id ? String(msg.from.id) : "";
  const scopedConfig = params.resolveTelegramGroupConfig(chatId, threadSpec.id, cfg);
  const { isTopicMessage: isDmTopic, botHasTopicsEnabled } = resolveTelegramDmTopicMode(
    params.botUser,
    msg,
  );
  const ownsTopic = () =>
    isGroup ||
    !isDmTopic ||
    !threadSpec.id ||
    isTelegramTopicBotCurrent(
      cfg,
      accountId,
      params.botUser.id,
      params.explicitBotUserId,
      params.botApiEndpointId,
    );
  if (!ownsTopic()) {
    return null;
  }
  const inspectedRoute = await inspectTelegramConversationRouteAsync({
    isDmTopic,
    cfg,
    accountId,
    chatId,
    isGroup,
    threadSpec,
    senderId,
    topicAgentId: scopedConfig.topicConfig?.agentId,
  });
  const { route } = inspectedRoute;
  const targetSessionKey = resolveTelegramTargetSession({
    cfg,
    route,
    bindingMode: inspectedRoute.bindingMode,
    chatId,
    isGroup,
    senderId,
    dmThreadId: threadSpec.scope === "dm" ? threadSpec.id : undefined,
    botHasTopicsEnabled,
  });
  const ingressParams = {
    cfg,
    accountId,
    chatId,
    isGroup,
    senderId,
    dmPolicy: telegramCfg.dmPolicy ?? "pairing",
  };
  const ownerThreadId = threadSpec.id;
  const agentId = route.agentId;
  const messageId = String(msg.message_id);
  const rawBody = msg.text ?? "";
  const conversation = telegramConversation({ ...ingressParams, resolvedThreadId: ownerThreadId });
  const channelIngress = await createTelegramIngressResolver({
    accountId,
    cfg,
    useDefaultPairingStore: false,
  }).event({
    subject: { stableId: senderId },
    conversation,
    contextBinding: {
      agentId,
      sessionKey: targetSessionKey,
      messageId,
      inboundEventKind: "user_request",
    },
    event: { kind: "native-command", authMode: "none", mayPair: false },
    dmPolicy: ingressParams.dmPolicy,
    groupPolicy: "allowlist",
    command: false,
  });
  const ownerContext = getTelegramRuntime().channel.inbound.buildContext({
    channel: "telegram",
    accountId,
    channelIngress,
    messageId,
    from: isGroup ? `telegram:group:${chatId}` : `telegram:${chatId}`,
    sender: { id: senderId },
    conversation,
    route: { agentId, routeSessionKey: targetSessionKey },
    reply: { to: `telegram:${chatId}`, messageThreadId: ownerThreadId },
    message: { rawBody, inboundEventKind: "user_request" },
  });
  const preContextCommandAccess = await resolveTelegramCommandIngressAuthorization({
    ...ingressParams,
    ownerContext,
  });
  const groupAllowContext = await resolveTelegramGroupAllowFromContext({
    cfg,
    chatId,
    accountId,
    dmPolicy: telegramCfg.dmPolicy,
    allowFrom: params.allowFrom,
    senderId,
    isGroup,
    threadSpec,
    groupAllowFrom: params.groupAllowFrom,
    skipPairingStoreRead: preContextCommandAccess.authorizedByConfig,
    readChannelAllowFromStore,
    resolveTelegramGroupConfig: () => scopedConfig,
  });
  const {
    resolvedThreadId,
    dmThreadId,
    storeAllowFrom,
    groupConfig,
    groupAllowOverride,
    effectiveGroupAllow,
  } = groupAllowContext;
  const effectiveDmPolicy = resolveTelegramEffectiveDmPolicy({
    isGroup,
    groupConfig,
    dmPolicy: telegramCfg.dmPolicy,
  });
  const requireTopic =
    !isGroup && groupConfig && "requireTopic" in groupConfig ? groupConfig.requireTopic : undefined;
  if (!isGroup && requireTopic === true && dmThreadId == null) {
    logVerbose(`Blocked telegram command in DM ${chatId}: requireTopic=true but no topic present`);
    return null;
  }
  const { effectiveAllow: dmAllow } = await resolveTelegramDmAllow({
    cfg,
    allowFrom: groupAllowOverride ?? params.allowFrom,
    accountId,
    senderId,
    storeAllowFrom: isGroup ? [] : storeAllowFrom,
    dmPolicy: effectiveDmPolicy,
  });
  const ignoreUnadmittedDmSender =
    !isGroup &&
    !preContextCommandAccess.senderIsOwner &&
    !preContextCommandAccess.authorizedByConfig &&
    (effectiveDmPolicy === "disabled" ||
      (effectiveDmPolicy === "allowlist" &&
        !dmAllow.hasWildcard &&
        !dmAllow.entries.includes(senderId)));
  const rejectNotAuthorized = async () => {
    if (ignoreUnadmittedDmSender) {
      logVerbose(`Dropped telegram native command in DM ${chatId} (sender not admitted)`);
      return null;
    }
    await withTelegramApiErrorLogging({
      operation: "sendMessage",
      fn: () =>
        bot.api.sendMessage(
          chatId,
          "You are not authorized to use this command.",
          threadParams ?? {},
        ),
    });
    return null;
  };

  const baseAccess = evaluateTelegramGroupBaseAccess({
    ...groupAllowContext,
    senderId,
    enforceAllowOverride: requireAuth,
    requireSenderForAllowOverride: true,
  });
  if (!baseAccess.allowed) {
    if (baseAccess.reason === "group-disabled") {
      logVerbose(`Blocked telegram command in group ${chatId} (group disabled)`);
      return null;
    }
    if (baseAccess.reason === "topic-disabled") {
      logVerbose(
        `Blocked telegram command in topic ${chatId} (${resolvedThreadId ?? "unknown"}) (topic disabled)`,
      );
      return null;
    }
    return await rejectNotAuthorized();
  }

  const policyAccess = evaluateTelegramGroupPolicyAccess({
    ...groupAllowContext,
    isGroup,
    chatId,
    cfg,
    telegramCfg,
    senderId,
    resolveGroupPolicy: params.resolveGroupPolicy,
    enforceAllowlistAuthorization: requireAuth && !preContextCommandAccess.authorizedByConfig,
    allowEmptyAllowlistEntries: true,
  });
  if (!policyAccess.allowed) {
    if (policyAccess.reason === "group-policy-disabled") {
      logVerbose("Blocked telegram command (groupPolicy: disabled)");
      return null;
    }
    if (
      policyAccess.reason === "group-policy-allowlist-no-sender" ||
      policyAccess.reason === "group-policy-allowlist-unauthorized"
    ) {
      return await rejectNotAuthorized();
    }
    if (policyAccess.reason === "group-chat-not-allowed") {
      logVerbose(`Blocked telegram command in group ${chatId} (group not allowed)`);
      return null;
    }
  }

  const { authorized: commandAuthorized, senderIsOwner } =
    await resolveTelegramCommandIngressAuthorization({
      ...ingressParams,
      dmPolicy: effectiveDmPolicy,
      resolvedThreadId,
      effectiveDmAllow: dmAllow,
      effectiveGroupAllow,
      eventKind: "native-command",
      ownerContext,
    });
  if (requireAuth && !commandAuthorized) {
    return await rejectNotAuthorized();
  }
  // Native menus can finish before ordinary message dispatch. Only an admitted
  // command in a confirmed topic can establish a directory entry.
  if (commandAuthorized) {
    await observeTelegramTopic({
      cfg,
      accountId,
      chatId,
      thread: threadSpec,
      isDmTopic,
      botUserId: params.botUser.id,
      explicitBotUserId: params.explicitBotUserId,
      defaultAgentId: route.agentId,
    });
  }
  return {
    chatId,
    isGroup,
    senderId,
    isDmTopic,
    threadSpec,
    threadParams,
    storeAllowFrom,
    commandAuthorized,
    senderIsOwner,
    route,
    targetSessionKey,
    inspectedRoute,
    ownsTopic,
    ownerContext,
  };
}

export async function prepareTelegramCommandDispatch(
  params: TelegramCommandExecutorParams & { requireAuth: boolean },
): Promise<TelegramCommandDispatch | null> {
  const runtimeCfg = getRuntimeConfig();
  const runtimeTelegramCfg = resolveTelegramAccount({
    cfg: runtimeCfg,
    accountId: params.accountId,
  }).config;
  const turnSettings = resolveTelegramMessageTurnSettings({
    accountId: params.accountId,
    cfg: runtimeCfg,
    telegramCfg: runtimeTelegramCfg,
    opts: params.opts,
  });
  const auth = await resolveTelegramCommandAuth({
    ...params,
    cfg: runtimeCfg,
    telegramCfg: runtimeTelegramCfg,
    allowFrom: turnSettings.allowFrom,
    groupAllowFrom: turnSettings.groupAllowFrom,
  });
  if (!auth) {
    return null;
  }
  const { route, bindingMode } = auth.inspectedRoute;
  const nativeCommandRuntime = await loadTelegramNativeCommandRuntime();
  if (!auth.ownsTopic()) {
    return null;
  }
  await touchTelegramConversationRoute(auth.inspectedRoute);
  if (bindingMode.kind === "configured") {
    const ensured = await nativeCommandRuntime.ensureConfiguredBindingRouteReady({
      cfg: runtimeCfg,
      bindingResolution: bindingMode.binding,
    });
    if (!ensured.ok) {
      logVerbose(
        `telegram native command: configured ACP binding unavailable for topic ${bindingMode.binding.record.conversation.conversationId}: ${ensured.error}`,
      );
      await withTelegramApiErrorLogging({
        operation: "sendMessage",
        runtime: params.runtime,
        fn: () =>
          params.bot.api.sendMessage(
            auth.chatId,
            "Configured ACP binding is unavailable right now. Please try again.",
            auth.threadParams ?? {},
          ),
      });
      return null;
    }
  }
  const mediaLocalRoots = nativeCommandRuntime.getAgentScopedMediaLocalRoots(
    runtimeCfg,
    route.agentId,
  );
  const richMessagesParams = {
    cfg: runtimeCfg,
    accountId: route.accountId,
    accountConfig: runtimeTelegramCfg,
  };
  const richMessages = resolveTelegramRichMessages(richMessagesParams);
  const tableMode = resolveTelegramTableMode(richMessagesParams);
  const chunkMode = nativeCommandRuntime.resolveChunkMode(runtimeCfg, "telegram", route.accountId);
  const deliveryOptions: DeliveryBaseOptions = {
    cfg: runtimeCfg,
    ownerAgentId: params.opts.ownerAgentId,
    chatId: String(auth.chatId),
    accountId: route.accountId,
    sessionKeyForInternalHooks: auth.targetSessionKey,
    policySessionKey: auth.targetSessionKey,
    mirrorIsGroup: auth.isGroup,
    mirrorGroupId: auth.isGroup ? String(auth.chatId) : undefined,
    token: params.opts.token,
    runtime: params.runtime,
    bot: params.bot,
    mediaLocalRoots,
    mediaMaxBytes: params.mediaMaxBytes,
    replyToMode: turnSettings.replyToMode,
    textLimit: turnSettings.textLimit,
    thread: auth.threadSpec,
    ...(auth.isDmTopic && auth.threadSpec.scope === "dm" && auth.threadSpec.id !== undefined
      ? {
          onMenuMessage: async (message) => {
            if (
              message.chat?.type !== "private" ||
              message.chat.id !== auth.chatId ||
              message.message_thread_id !== auth.threadSpec.id
            ) {
              return;
            }
            // Keep only the routing receipt. Login menus and command arguments
            // must not enter the message history through callback recovery.
            await recordOutboundMessageForPromptContext({
              cfg: runtimeCfg,
              account: { accountId: route.accountId },
              ownerAgentId: params.opts.ownerAgentId,
              botUserId: params.botUser.id,
              chatId: auth.chatId,
              messageId: message.message_id,
              message: {
                chat: { id: auth.chatId, type: "private" },
                date: message.date,
                message_thread_id: message.message_thread_id,
              },
              contextThread: auth.threadSpec,
              inboundDmTopicId: auth.threadSpec.id,
              historyEligible: false,
            });
          },
        }
      : {}),
    tableMode,
    chunkMode,
    linkPreview: runtimeTelegramCfg.linkPreview,
    richMessages,
  };
  const storePath = nativeCommandRuntime.resolveStorePath(runtimeCfg.session?.store, {
    agentId: route.agentId,
  });
  const entry = await nativeCommandRuntime.getSessionEntryAsync({
    agentId: route.agentId,
    sessionKey: auth.targetSessionKey,
    storePath,
  });
  let transcriptSessionId = entry?.sessionId?.trim() || undefined;
  return {
    ...params,
    runtimeCfg,
    runtimeTelegramCfg,
    ...auth,
    nativeCommandRuntime,
    deliveryOptions,
    transcript: {
      storePath,
      sessionId: transcriptSessionId,
      authProfileId: entry?.authProfileOverride,
    },
    loadDeliveryRuntime: loadTelegramNativeCommandDeliveryRuntime,
    recordDeliveredReply: async (commandText, replyText, replyId) => {
      const result = await nativeCommandRuntime.recordDeliveredCommandExchange({
        config: runtimeCfg,
        agentId: route.agentId,
        sessionKey: auth.targetSessionKey,
        expectedSessionId: transcriptSessionId,
        commandText,
        replyText,
        commandId: `telegram:${route.accountId}:${auth.chatId}:${params.msg.message_id}`,
        replyId,
      });
      if (result.ok) {
        transcriptSessionId = result.target.sessionId;
      } else {
        logVerbose(`telegram command transcript skipped: ${result.reason}`);
      }
    },
  };
}
