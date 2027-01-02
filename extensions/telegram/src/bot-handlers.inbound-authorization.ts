import type { Message } from "grammy/types";
import type { ChannelIngressContextBinding } from "openclaw/plugin-sdk/channel-ingress-runtime";
import { hasControlCommand } from "openclaw/plugin-sdk/command-detection";
import type {
  DmPolicy,
  OpenClawConfig,
  TelegramAccountConfig,
  TelegramGroupConfig,
} from "openclaw/plugin-sdk/config-contracts";
import {
  readChannelAllowFromStore,
  upsertChannelPairingRequest,
} from "openclaw/plugin-sdk/conversation-runtime";
import { readRuntimeConfig as getRuntimeConfig } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { resolveTelegramDmAllow } from "./access-groups.js";
import { resolveTelegramAccount } from "./accounts.js";
import {
  normalizeDmAllowFromWithStore,
  resolveTelegramEffectiveDmPolicy,
  type NormalizedAllowFrom,
} from "./bot-access.js";
import type { RegisterTelegramHandlerParams } from "./bot-handlers.types.js";
import type { TelegramChannelIngressResolver } from "./bot-message-context.types.js";
import { resolveTelegramMessageTurnSettings } from "./bot-message.js";
import {
  resolveTelegramGroupAllowFromContext,
  resolveTelegramMessageThreadSpec,
  getTelegramTextParts,
  resolveTelegramPrimaryMedia,
  type TelegramThreadSpec,
} from "./bot/helpers.js";
import { enforceTelegramDmAccess, isTelegramDmAccessAllowed } from "./dm-access.js";
import {
  evaluateTelegramGroupBaseAccess,
  evaluateTelegramGroupPolicyAccess,
  resolveTelegramEffectiveGroupPolicy,
} from "./group-access.js";
import {
  createTelegramAdmittedSenderIngress,
  createTelegramIngressResolver,
  resolveTelegramCommandIngressAuthorization,
  resolveTelegramNativeCommandAdmission,
  resolveTelegramEventIngressAuthorization,
  telegramAllowEntries,
} from "./ingress.js";

export type TelegramEventAuthorizationMode =
  | "reaction"
  | "callback-scope"
  | "callback-allowlist"
  | "callback-runtime-allowlist";

export interface TelegramHandlerAuthorization {
  resolveTelegramEventAuthorizationContext: (params: {
    cfg: OpenClawConfig;
    chatId: number;
    isGroup: boolean;
    senderId?: string;
    threadSpec: TelegramThreadSpec;
    msg?: Message;
  }) => Promise<TelegramEventAuthorizationContext>;
  authorizeTelegramEventSender: (params: {
    chatId: number;
    chatTitle?: string;
    isGroup: boolean;
    senderId: string;
    mode: TelegramEventAuthorizationMode;
    context: TelegramEventAuthorizationContext;
  }) => Promise<TelegramChannelIngressResolver | undefined>;
  isTelegramModelCallbackAuthorized: (params: {
    chatId: number;
    isGroup: boolean;
    senderId: string;
    context: TelegramEventAuthorizationContext;
  }) => Promise<boolean>;
  isTelegramAbortAuthorized: (params: {
    chatId: number;
    isGroup: boolean;
    senderId: string;
    gate: Extract<TelegramInboundGate, { allowed: true }>;
  }) => Promise<boolean>;
  authorizeInboundMessage: (params: {
    msg: Message;
    chatId: number;
    isGroup: boolean;
    isForum: boolean;
    senderId: string;
    requireConfiguredGroup: boolean;
    dmAccess: "challenge" | "silent";
    replyToDeniedCommand?: boolean;
  }) => Promise<TelegramInboundGate>;
}

export function createTelegramHandlerAuthorization({
  accountId,
  nativeCommandNames,
  bot,
  opts,
  logger,
  resolveGroupPolicy,
  resolveTelegramGroupConfig,
}: RegisterTelegramHandlerParams): TelegramHandlerAuthorization {
  const shouldSkipGroupMessage = (
    params: Parameters<typeof shouldSkipTelegramGroupMessage>[0],
    context: TelegramEventAuthorizationContext,
  ) => shouldSkipTelegramGroupMessage(params, context, { logger, resolveGroupPolicy });

  const TELEGRAM_EVENT_AUTH_RULES: Record<
    TelegramEventAuthorizationMode,
    {
      enforceDirectAuthorization: boolean;
      enforceGroupAllowlistAuthorization: boolean;
      deniedDmReason: string;
      deniedGroupReason: string;
    }
  > = {
    reaction: {
      enforceDirectAuthorization: true,
      enforceGroupAllowlistAuthorization: false,
      deniedDmReason: "reaction unauthorized by dm policy/allowlist",
      deniedGroupReason: "reaction unauthorized by group allowlist",
    },
    "callback-scope": {
      enforceDirectAuthorization: false,
      enforceGroupAllowlistAuthorization: false,
      deniedDmReason: "callback unauthorized by inlineButtonsScope",
      deniedGroupReason: "callback unauthorized by inlineButtonsScope",
    },
    "callback-allowlist": {
      enforceDirectAuthorization: true,
      enforceGroupAllowlistAuthorization: false,
      deniedDmReason: "callback unauthorized by inlineButtonsScope allowlist",
      deniedGroupReason: "callback unauthorized by inlineButtonsScope allowlist",
    },
    "callback-runtime-allowlist": {
      enforceDirectAuthorization: true,
      enforceGroupAllowlistAuthorization: true,
      deniedDmReason: "runtime callback unauthorized by allowlist",
      deniedGroupReason: "runtime callback unauthorized by group allowlist",
    },
  };

  const resolveTelegramEventAuthorizationContext = async (
    params: Parameters<TelegramHandlerAuthorization["resolveTelegramEventAuthorizationContext"]>[0],
  ): Promise<TelegramEventAuthorizationContext> => {
    const authorizationCfg = params.cfg;
    const authorizationTelegramCfg = resolveTelegramAccount({
      cfg: authorizationCfg,
      accountId,
    }).config;
    const authorizationSettings = resolveTelegramMessageTurnSettings({
      accountId,
      cfg: authorizationCfg,
      telegramCfg: authorizationTelegramCfg,
      opts,
    });
    const nativeCommandAccess = params.msg
      ? await resolveTelegramNativeCommandAdmission({
          msg: params.msg,
          nativeCommandNames,
          botUsername: bot.botInfo?.username ?? opts.botInfo?.username,
          cfg: authorizationCfg,
          accountId,
          dmPolicy: authorizationSettings.dmPolicy,
          isGroup: params.isGroup,
          chatId: params.chatId,
          senderId: params.senderId ?? "",
        })
      : undefined;
    const commandAuthorizedByConfig = nativeCommandAccess?.authorizedByConfig ?? false;
    const groupAllowContext = await resolveTelegramGroupAllowFromContext({
      cfg: authorizationCfg,
      chatId: params.chatId,
      accountId,
      dmPolicy: authorizationSettings.dmPolicy,
      allowFrom: authorizationSettings.allowFrom,
      senderId: params.senderId,
      isGroup: params.isGroup,
      threadSpec: params.threadSpec,
      groupAllowFrom: authorizationSettings.groupAllowFrom,
      skipPairingStoreRead: commandAuthorizedByConfig,
      readChannelAllowFromStore,
      resolveTelegramGroupConfig,
    });
    const effectiveDmPolicy = resolveTelegramEffectiveDmPolicy({
      isGroup: params.isGroup,
      groupConfig: groupAllowContext.groupConfig,
      dmPolicy: authorizationSettings.dmPolicy,
    });
    return {
      cfg: authorizationCfg,
      commandAuthorizedByConfig,
      nativeCommandAccess,
      allowFrom: authorizationSettings.allowFrom,
      telegramCfg: authorizationTelegramCfg,
      dmPolicy: effectiveDmPolicy,
      ...groupAllowContext,
    };
  };

  const resolveEventDmAllow = async (
    context: TelegramEventAuthorizationContext,
    senderId: string,
    storeAllowFrom = context.storeAllowFrom,
  ) =>
    (
      await resolveTelegramDmAllow({
        cfg: context.cfg,
        allowFrom: context.groupAllowOverride ?? context.allowFrom,
        accountId,
        senderId,
        storeAllowFrom,
        dmPolicy: context.dmPolicy,
      })
    ).effectiveAllow;

  const authorizeTelegramEventSender = async (
    params: Parameters<TelegramHandlerAuthorization["authorizeTelegramEventSender"]>[0],
  ): Promise<TelegramChannelIngressResolver | undefined> => {
    const { chatId, chatTitle, isGroup, senderId, mode, context } = params;
    const { dmPolicy, resolvedThreadId, effectiveGroupAllow } = context;
    const authRules = TELEGRAM_EVENT_AUTH_RULES[mode];
    const {
      enforceDirectAuthorization,
      enforceGroupAllowlistAuthorization,
      deniedDmReason,
      deniedGroupReason,
    } = authRules;
    if (shouldSkipGroupMessage({ isGroup, chatId, chatTitle, senderId }, context)) {
      return undefined;
    }

    if (isGroup ? enforceGroupAllowlistAuthorization : enforceDirectAuthorization) {
      const effectiveDmAllow = isGroup
        ? normalizeDmAllowFromWithStore({ allowFrom: [], dmPolicy })
        : await resolveEventDmAllow(context, senderId);
      const eventAccess = await resolveTelegramEventIngressAuthorization({
        accountId,
        dmPolicy,
        isGroup,
        chatId,
        resolvedThreadId,
        senderId,
        effectiveDmAllow,
        effectiveGroupAllow,
        enforceGroupAuthorization: isGroup,
        eventKind: mode === "reaction" ? "reaction" : "button",
      });
      if (eventAccess.decision !== "allow") {
        const subject = isGroup
          ? "group sender"
          : eventAccess.reasonCode === "dm_policy_disabled"
            ? "direct event from"
            : "direct sender";
        logVerbose(
          `Blocked telegram ${subject} ${senderId || "unknown"} (${isGroup ? deniedGroupReason : deniedDmReason})`,
        );
        return undefined;
      }
    }
    return createTelegramAdmittedSenderIngress({
      accountId,
      cfg: context.cfg,
      chatId,
      isGroup,
      senderId,
      threadId: context.threadSpec.id,
      eventKind: mode === "reaction" ? "reaction" : "button",
    });
  };

  const isTelegramModelCallbackAuthorized = async (
    params: Parameters<TelegramHandlerAuthorization["isTelegramModelCallbackAuthorized"]>[0],
  ): Promise<boolean> => {
    const { chatId, isGroup, senderId, context } = params;
    const cfgLocal = context.cfg;
    const dmAllow = await resolveEventDmAllow(
      context,
      senderId,
      isGroup ? [] : context.storeAllowFrom,
    );
    return (
      await resolveTelegramCommandIngressAuthorization({
        accountId,
        cfg: cfgLocal,
        dmPolicy: context.dmPolicy,
        isGroup,
        chatId,
        resolvedThreadId: context.resolvedThreadId,
        senderId,
        effectiveDmAllow: dmAllow,
        effectiveGroupAllow: context.effectiveGroupAllow,
        eventKind: "button",
      })
    ).authorized;
  };
  const isTelegramAbortAuthorized = async ({
    chatId,
    isGroup,
    senderId,
    gate,
  }: Parameters<
    TelegramHandlerAuthorization["isTelegramAbortAuthorized"]
  >[0]): Promise<boolean> => {
    const { cfg, dmPolicy, effectiveGroupAllow, threadSpec } = gate.context;
    return (
      await resolveTelegramCommandIngressAuthorization({
        accountId,
        cfg,
        dmPolicy,
        isGroup,
        chatId,
        resolvedThreadId:
          threadSpec.scope === "forum" || threadSpec.scope === "direct-messages"
            ? threadSpec.id
            : undefined,
        senderId,
        effectiveDmAllow: gate.effectiveDmAllow,
        effectiveGroupAllow,
        eventKind: "message",
        allowTextCommands: true,
        hasControlCommand: true,
        modeWhenAccessGroupsOff: "allow",
        includeDmAllowForGroupCommands: false,
      })
    ).authorized;
  };
  const authorizeInboundMessage = async (
    params: Parameters<TelegramHandlerAuthorization["authorizeInboundMessage"]>[0],
  ): Promise<TelegramInboundGate> => {
    const authorizationCfg = getRuntimeConfig();
    const context = await resolveTelegramEventAuthorizationContext({
      cfg: authorizationCfg,
      msg: params.msg,
      chatId: params.chatId,
      isGroup: params.isGroup,
      senderId: params.senderId,
      threadSpec: resolveTelegramMessageThreadSpec(params.msg, params.isForum),
    });
    const {
      dmPolicy,
      resolvedThreadId,
      dmThreadId,
      groupConfig,
      topicConfig,
      effectiveGroupAllow,
      telegramCfg: authorizationTelegramCfg,
    } = context;
    const effectiveDmAllow = await resolveEventDmAllow(context, params.senderId);
    const refuseOwnerCommand =
      params.replyToDeniedCommand === true &&
      params.isGroup &&
      context.nativeCommandAccess?.senderIsOwner === true &&
      !context.nativeCommandAccess.authorized;

    if (params.requireConfiguredGroup && (!groupConfig || groupConfig.enabled === false)) {
      logVerbose(`Blocked telegram channel ${params.chatId} (channel disabled)`);
      return { allowed: false };
    }

    if (
      shouldSkipGroupMessage(
        {
          isGroup: params.isGroup,
          chatId: params.chatId,
          chatTitle: params.msg.chat.title,
          senderId: params.senderId,
          commandAuthorized: context.commandAuthorizedByConfig,
        },
        context,
      )
    ) {
      return { allowed: false };
    }

    if (refuseOwnerCommand) {
      return {
        allowed: false,
        refusal: {
          text: "You are not authorized to use this command.",
          context,
        },
      };
    }

    if (!params.isGroup) {
      const requireTopic =
        groupConfig && "requireTopic" in groupConfig ? groupConfig.requireTopic : undefined;
      if (requireTopic === true && dmThreadId == null) {
        logVerbose(`Blocked telegram DM ${params.chatId}: requireTopic=true but no topic present`);
        return { allowed: false };
      }
      const dmAuthorized =
        context.commandAuthorizedByConfig ||
        (params.dmAccess === "challenge"
          ? await enforceTelegramDmAccess({
              isGroup: params.isGroup,
              dmPolicy,
              msg: params.msg,
              chatId: params.chatId,
              effectiveDmAllow,
              accountId,
              bot,
              logger,
              upsertPairingRequest: upsertChannelPairingRequest,
            })
          : await isTelegramDmAccessAllowed({
              dmPolicy,
              msg: params.msg,
              chatId: params.chatId,
              effectiveDmAllow,
              accountId,
            }));
      if (!dmAuthorized) {
        return { allowed: false };
      }
    }

    if (!params.isGroup && resolveTelegramPrimaryMedia(params.msg)) {
      const text = getTelegramTextParts(params.msg).text;
      const commandOptions = { botUsername: bot.botInfo?.username ?? opts.botInfo?.username };
      if (hasControlCommand(text, undefined, commandOptions)) {
        // A disabled command is still a command, never an ordinary media request.
        if (!hasControlCommand(text, authorizationCfg, commandOptions)) {
          return { allowed: false };
        }
        const commandAccess = await resolveTelegramCommandIngressAuthorization({
          accountId,
          cfg: authorizationCfg,
          dmPolicy,
          isGroup: false,
          chatId: params.chatId,
          resolvedThreadId,
          senderId: params.senderId,
          effectiveDmAllow,
          allowTextCommands: true,
          hasControlCommand: true,
          modeWhenAccessGroupsOff: "allow",
        });
        if (commandAccess.shouldBlockControlCommand) {
          return { allowed: false };
        }
      }
    }

    // The canonical context builder owns final routing after any buffering.
    // Memoize its first exact result so retries cannot mint replacement authority.
    const ingressResolver = createTelegramIngressResolver({
      accountId,
      cfg: authorizationCfg,
    });
    const groupPolicy = resolveTelegramEffectiveGroupPolicy({
      cfg: authorizationCfg,
      telegramCfg: authorizationTelegramCfg,
      groupConfig: params.isGroup ? (groupConfig as TelegramGroupConfig | undefined) : undefined,
      topicConfig,
    });
    let admittedIngress: ReturnType<typeof ingressResolver.message> | undefined;
    const resolveChannelIngress = (contextBinding: ChannelIngressContextBinding) =>
      (admittedIngress ??= ingressResolver.message({
        ...(context.commandAuthorizedByConfig
          ? {
              event: { kind: "native-command", authMode: "command", mayPair: false } as const,
              command: { commandOwnerAllowFrom: [params.senderId] },
            }
          : {}),
        subject: { stableId: params.senderId },
        conversation: {
          kind: params.isGroup ? "group" : "direct",
          id: String(params.chatId),
          ...(params.isGroup && resolvedThreadId != null
            ? { parentId: String(params.chatId) }
            : {}),
          ...(context.threadSpec.id != null ? { threadId: String(context.threadSpec.id) } : {}),
        },
        contextBinding,
        dmPolicy,
        groupPolicy:
          groupPolicy === "allowlist" && !effectiveGroupAllow.hasEntries ? "open" : groupPolicy,
        allowFrom: telegramAllowEntries(effectiveDmAllow),
        groupAllowFrom: telegramAllowEntries(effectiveGroupAllow),
      }));
    return { allowed: true, context, effectiveDmAllow, resolveChannelIngress };
  };

  return {
    resolveTelegramEventAuthorizationContext,
    authorizeTelegramEventSender,
    isTelegramModelCallbackAuthorized,
    isTelegramAbortAuthorized,
    authorizeInboundMessage,
  };
}

type TelegramEventAuthorizationContext = Awaited<
  ReturnType<typeof resolveTelegramGroupAllowFromContext>
> & {
  commandAuthorizedByConfig: boolean;
  nativeCommandAccess?: Awaited<ReturnType<typeof resolveTelegramNativeCommandAdmission>>;
  cfg: OpenClawConfig;
  telegramCfg: TelegramAccountConfig;
  allowFrom?: Array<string | number>;
  dmPolicy: DmPolicy;
};

type TelegramInboundGate =
  | { allowed: false; refusal?: { text: string; context: TelegramEventAuthorizationContext } }
  | {
      allowed: true;
      context: TelegramEventAuthorizationContext;
      effectiveDmAllow: NormalizedAllowFrom;
      resolveChannelIngress: (
        contextBinding: ChannelIngressContextBinding,
      ) => ReturnType<ReturnType<typeof createTelegramIngressResolver>["message"]>;
    };

function shouldSkipTelegramGroupMessage(
  params: {
    isGroup: boolean;
    chatId: string | number;
    chatTitle?: string;
    senderId: string;
    commandAuthorized?: boolean;
  },
  context: TelegramEventAuthorizationContext,
  runtime: Pick<RegisterTelegramHandlerParams, "logger" | "resolveGroupPolicy">,
): boolean {
  const {
    resolvedThreadId,
    effectiveGroupAllow,
    hasGroupAllowOverride,
    groupConfig,
    topicConfig,
    cfg,
    telegramCfg,
  } = context;
  const { isGroup, chatId, chatTitle, senderId } = params;
  const baseAccess = evaluateTelegramGroupBaseAccess({
    groupConfig,
    topicConfig,
    hasGroupAllowOverride,
    effectiveGroupAllow,
    senderId,
    enforceAllowOverride: true,
    requireSenderForAllowOverride: true,
  });
  if (!baseAccess.allowed) {
    logVerbose(
      {
        "group-disabled": `Blocked telegram group ${chatId} (group disabled)`,
        "topic-disabled": `Blocked telegram topic ${chatId} (${resolvedThreadId ?? "unknown"}) (topic disabled)`,
        "group-override-unauthorized": `Blocked telegram group sender ${senderId || "unknown"} (group allowFrom override)`,
      }[baseAccess.reason],
    );
    return true;
  }
  if (!isGroup) {
    return false;
  }
  const policyAccess = evaluateTelegramGroupPolicyAccess({
    isGroup,
    chatId,
    cfg,
    telegramCfg,
    topicConfig,
    groupConfig,
    effectiveGroupAllow,
    senderId,
    resolveGroupPolicy: runtime.resolveGroupPolicy,
    enforceAllowlistAuthorization: !params.commandAuthorized,
    allowEmptyAllowlistEntries: false,
  });
  if (policyAccess.allowed) {
    return false;
  }
  const reasonMessage = {
    "group-policy-disabled": "Blocked telegram group message (groupPolicy: disabled)",
    "group-policy-allowlist-no-sender":
      "Blocked telegram group message (no sender ID, groupPolicy: allowlist)",
    "group-policy-allowlist-empty":
      "Blocked telegram group message (groupPolicy: allowlist, no group allowlist entries)",
    "group-policy-allowlist-unauthorized": `Blocked telegram group message from ${senderId} (groupPolicy: allowlist)`,
    "group-chat-not-allowed": undefined,
  }[policyAccess.reason];
  if (reasonMessage) {
    logVerbose(reasonMessage);
  } else {
    runtime.logger.info(
      { chatId, title: chatTitle, reason: "not-allowed" },
      "skipping group message",
    );
  }
  return true;
}
