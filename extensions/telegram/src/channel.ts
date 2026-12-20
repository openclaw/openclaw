import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/account-id";
import {
  buildDmGroupAccountAllowlistAdapter,
  createNestedAllowlistOverrideResolver,
} from "openclaw/plugin-sdk/allowlist-config-edit";
import { clearAccountFieldsFromConfigSection } from "openclaw/plugin-sdk/channel-config-helpers";
import {
  buildChannelOutboundSessionRoute,
  buildThreadAwareOutboundSessionRoute,
  createChatChannelPlugin,
  type ChannelPlugin,
} from "openclaw/plugin-sdk/channel-core";
import {
  createAccountStatusSink,
  createChannelMessageAdapterFromOutbound,
} from "openclaw/plugin-sdk/channel-outbound";
import { createPairingPrefixStripper } from "openclaw/plugin-sdk/channel-pairing";
import {
  PAIRING_APPROVED_MESSAGE,
  buildTokenChannelStatusSummary,
  projectCredentialSnapshotFields,
} from "openclaw/plugin-sdk/channel-status";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createChannelDirectoryAdapter } from "openclaw/plugin-sdk/directory-runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { channelBlockedPatch } from "openclaw/plugin-sdk/gateway-runtime";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { resolveAgentRoute, type RoutePeer } from "openclaw/plugin-sdk/routing";
import {
  createComputedAccountStatusAdapter,
  createDefaultChannelRuntimeState,
} from "openclaw/plugin-sdk/status-helpers";
import { normalizeOptionalLowercaseString } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  findTelegramTokenOwnerAccountId,
  formatDuplicateTelegramTokenReason,
  inspectTelegramAccount,
} from "./account-inspect.js";
import {
  releaseRemovedTelegramAccountThrottler,
  releaseRotatedTelegramAccountThrottler,
  releaseStoppedTelegramAccountResources,
} from "./account-throttler-lifecycle.js";
import {
  mergeTelegramAccountConfig,
  resolveDefaultTelegramAccountId,
  resolveTelegramAccount,
  resolveTelegramAccountConfig,
  type ResolvedTelegramAccount,
} from "./accounts.js";
import { TELEGRAM_THREAD_CONTROLS } from "./action-names.js";
import {
  readTelegramDeliveryThreadId,
  readTelegramThreadControlTarget,
  readTelegramThreadId,
  readTelegramTopicEditThreadId,
} from "./action-params.js";
import { resolveTelegramAutoThreadId } from "./action-threading.js";
import { telegramAgentPrompt } from "./agent-prompt.js";
import { lookupTelegramChatId } from "./api-fetch.js";
import { telegramApiEndpointId, telegramTopicOwnerId } from "./api-root.js";
import { telegramApprovalCapability } from "./approval-native.js";
import * as auditModule from "./audit.js";
import {
  deleteCachedTelegramBotInfo,
  readCachedTelegramBotInfo,
  writeCachedTelegramBotInfo,
} from "./bot-info-cache.js";
import type { TelegramBotInfo } from "./bot-info.js";
import { buildTelegramRoutingTarget } from "./bot/helpers.js";
import { telegramMessageActions, telegramThreadOperations } from "./channel-actions.js";
import {
  buildTelegramCommandsListChannelData,
  buildTelegramModelBrowseChannelData,
  buildTelegramModelsAddProviderChannelData,
  buildTelegramModelsListChannelData,
  buildTelegramModelsProviderChannelData,
} from "./command-ui.js";
import { resolveTelegramConfigAccessorAccount, telegramConfigAdapter } from "./config-adapter.js";
import {
  captureTelegramBoundConversationPermissions,
  prepareTelegramConversationRouteOwnersAsync,
  prepareTelegramOutboundConversationPermissionKeys,
} from "./conversation-route-owner.js";
import { resolveTelegramOutboundDirectBaseSessionKey } from "./conversation-route.js";
import {
  listTelegramDirectoryGroupsFromConfig,
  listTelegramDirectoryGroupsLive,
  listTelegramDirectoryPeersFromConfig,
} from "./directory-config.js";
import { telegramDoctor } from "./doctor.js";
import { buildTelegramExecApprovalPendingPayload } from "./exec-approval-forwarding.js";
import { shouldSuppressLocalTelegramExecApprovalPrompt } from "./exec-approvals.js";
import {
  resolveTelegramGroupRequireMention,
  resolveTelegramGroupToolPolicy,
} from "./group-policy.js";
import * as monitorModule from "./monitor.js";
import { looksLikeTelegramTargetId, normalizeTelegramMessagingTarget } from "./normalize.js";
import { createTelegramOutboundAdapter, resolveTelegramSend } from "./outbound-adapter.js";
import { parseTelegramOutboundThread, parseTelegramThreadId } from "./outbound-params.js";
import type { TelegramProbe } from "./probe.js";
import * as probeModule from "./probe.js";
import { telegramDurableFinalPolicy } from "./prompt-context-projection.js";
import { resolveTelegramStartupProbeTimeoutMs } from "./request-timeouts.js";
import { getTelegramRuntime } from "./runtime.js";
import { telegramSecurityAdapter } from "./security.js";
import { loadTelegramSendModule } from "./send-runtime.js";
import {
  resolveTelegramSessionConversation,
  resolveTelegramSessionTarget,
} from "./session-conversation.js";
import { telegramSetupContract } from "./setup-core.js";
import { createTelegramSetupPluginBase } from "./setup-plugin.js";
import { telegramSetupWizard } from "./setup-surface.js";
import { withTelegramStartupProbeSlot } from "./startup-probe-limiter.js";
import { collectTelegramStatusIssues } from "./status-issues.js";
import {
  matchesTelegramTopicAddress,
  normalizeTelegramChatId,
  parseTelegramTarget,
  telegramDirectMessaging,
} from "./targets.js";
import { telegramThreadBindingSupport } from "./thread-bindings-channel.js";
import {
  buildTelegramThreadingToolContext,
  matchesTelegramToolContextTarget,
} from "./threading-tool-context.js";
import { resolveTelegramAccountBotId, resolveTelegramToken } from "./token.js";
import {
  parseTelegramTopicConversation,
  buildTelegramConversationId,
  formatTelegramDeliveryTarget,
  resolveTelegramConversationRef,
  resolveTelegramDeliveryTarget,
  resolveTelegramDeliveryRoute,
  telegramBindingPeer,
} from "./topic-conversation.js";

const loadTelegramUpdateOffsetRuntime = createLazyRuntimeModule(
  () => import("../update-offset-runtime-api.js"),
);

async function deleteStartupBotInfoCache(accountId: string): Promise<void> {
  await deleteCachedTelegramBotInfo({ accountId }).catch(() => undefined);
}

function formatTelegramUnauthorizedTokenError(
  account: ResolvedTelegramAccount,
  status: 401 | 404,
): string {
  const source =
    account.tokenSource === "none" ? "no configured token" : `${account.tokenSource} token`;
  const credentialPath =
    account.accountId === DEFAULT_ACCOUNT_ID
      ? "channels.telegram.botToken, channels.telegram.tokenFile, or TELEGRAM_BOT_TOKEN"
      : `channels.telegram.accounts.${account.accountId}.botToken/tokenFile`;
  return `Telegram bot token unauthorized for account "${account.accountId}" (getMe returned ${status} from Telegram; source: ${source}). Update ${credentialPath} with the current BotFather token.`;
}

function pendingTelegramThreadTarget(to: string, threadId: string | number) {
  const { expectedThreadChatId } = parseTelegramOutboundThread(threadId);
  const target = parseTelegramTarget(to);
  return expectedThreadChatId && target.chatType === "unknown"
    ? { lookupTarget: target.chatId, expectedThreadChatId }
    : undefined;
}

type TelegramHeartbeat = NonNullable<ChannelPlugin["heartbeat"]>;

async function sendTelegramHeartbeatTyping(
  { cfg, to, accountId, threadId }: Parameters<NonNullable<TelegramHeartbeat["sendTyping"]>>[0],
  guard?: Pick<
    Parameters<NonNullable<TelegramHeartbeat["sendTypingGuarded"]>>[0],
    "signal" | "assertPlatformSendAuthorized"
  >,
) {
  const { sendTypingTelegram } = await loadTelegramSendModule();
  await sendTypingTelegram(to, {
    cfg,
    ...(accountId ? { accountId } : {}),
    ...parseTelegramOutboundThread(threadId),
    ...guard,
  });
}

const telegramChannelOutbound = createTelegramOutboundAdapter({
  shouldSuppressLocalPayloadPrompt: shouldSuppressLocalTelegramExecApprovalPrompt,
  beforeDeliverPayload: async ({ cfg, target, hint }) => {
    if (hint?.kind !== "approval-pending" || hint.approvalKind !== "exec") {
      return;
    }
    const { sendTypingTelegram } = await loadTelegramSendModule();
    await sendTypingTelegram(target.to, {
      cfg,
      accountId: target.accountId ?? undefined,
      ...parseTelegramOutboundThread(target.threadId),
    }).catch(() => {});
  },
  shouldTreatDeliveredTextAsVisible: ({ kind }) => kind !== "final",
  preferFinalAssistantVisibleText: true,
});

const telegramMessageAdapter = createChannelMessageAdapterFromOutbound<OpenClawConfig>({
  id: "telegram",
  live: {
    capabilities: {
      draftPreview: true,
      previewFinalization: true,
      progressUpdates: true,
    },
    finalizer: {
      capabilities: {
        finalEdit: true,
        normalFallback: true,
        previewReceipt: true,
        retainOnAmbiguousFailure: true,
      },
    },
  },
  receive: {
    defaultAckPolicy: "after_agent_dispatch",
    supportedAckPolicies: ["after_receive_record", "after_agent_dispatch"],
  },
  outbound: telegramChannelOutbound,
});
telegramMessageAdapter.durableFinal = {
  ...telegramMessageAdapter.durableFinal,
  ...telegramDurableFinalPolicy,
};

function normalizeTelegramAcpConversationId(conversationId: string, parentConversationId?: string) {
  const parsed = parseTelegramTopicConversation({ conversationId, parentConversationId });
  if (!parsed || !parsed.chatId.startsWith("-")) {
    return null;
  }
  return {
    conversationId: parsed.canonicalConversationId,
    parentConversationId: parsed.chatId,
  };
}

function resolveTelegramInboundConversation(params: {
  to?: string;
  conversationId?: string;
  parentConversationId?: string;
  threadId?: string | number;
}) {
  const ref = resolveTelegramConversationRef(params);
  return ref ? { conversationId: ref.conversationId, parentConversationId: ref.chatId } : null;
}

function resolveTelegramNativeTopicThreadId(
  threadId?: string | number,
  nativeTopicId?: number,
): string | number | undefined {
  if (nativeTopicId !== undefined) {
    return nativeTopicId;
  }
  if (threadId === undefined) {
    return undefined;
  }
  const parsedThreadId = parseTelegramThreadId(threadId);
  if (parsedThreadId !== undefined) {
    return parsedThreadId;
  }
  if (typeof threadId === "string") {
    const canonicalMatch = /:(\d+)$/.exec(threadId.trim());
    if (canonicalMatch?.[1]) {
      return Number(canonicalMatch[1]);
    }
  }
  return threadId;
}

const resolveTelegramAllowlistGroupOverrides = createNestedAllowlistOverrideResolver({
  resolveRecord: (account: ResolvedTelegramAccount) => account.config.groups,
  outerLabel: (groupId) => groupId,
  resolveOuterEntries: (groupCfg) => groupCfg?.allowFrom,
  resolveChildren: (groupCfg) => groupCfg?.topics,
  innerLabel: (groupId, topicId) => `${groupId} topic ${topicId}`,
  resolveInnerEntries: (topicCfg) => topicCfg?.allowFrom,
});

export const telegramPlugin = createChatChannelPlugin({
  base: {
    ...createTelegramSetupPluginBase({
      setupWizard: telegramSetupWizard,
      setupContract: telegramSetupContract,
    }),
    commands: {
      nativeCommandsAutoEnabled: true,
      nativeSkillsAutoEnabled: true,
      buildCommandsListChannelData: buildTelegramCommandsListChannelData,
      buildModelsMenuChannelData: buildTelegramModelsProviderChannelData,
      buildModelsProviderChannelData: buildTelegramModelsProviderChannelData,
      buildModelsAddProviderChannelData: buildTelegramModelsAddProviderChannelData,
      buildModelsListChannelData: buildTelegramModelsListChannelData,
      buildModelBrowseChannelData: buildTelegramModelBrowseChannelData,
    },
    doctor: telegramDoctor,
    security: telegramSecurityAdapter,
    allowlist: buildDmGroupAccountAllowlistAdapter({
      channelId: "telegram",
      resolveAccount: resolveTelegramAccount,
      normalize: ({ cfg, accountId, values }) =>
        telegramConfigAdapter.formatAllowFrom!({ cfg, accountId, allowFrom: values }),
      resolveDmAllowFrom: (account) => account.config.allowFrom,
      resolveGroupAllowFrom: (account) => account.config.groupAllowFrom,
      resolveDmPolicy: (account) => account.config.dmPolicy,
      resolveGroupPolicy: (account) => account.config.groupPolicy,
      resolveGroupOverrides: resolveTelegramAllowlistGroupOverrides,
    }),
    bindings: {
      selfParentConversationByDefault: true,
      compileConfiguredBinding: ({ conversationId }) =>
        normalizeTelegramAcpConversationId(conversationId),
      matchInboundConversation: ({ compiledBinding, conversationId, parentConversationId }) => {
        const binding = normalizeTelegramAcpConversationId(compiledBinding.conversationId);
        if (!binding) {
          return null;
        }
        const incoming = normalizeTelegramAcpConversationId(conversationId, parentConversationId);
        return incoming && binding.conversationId === incoming.conversationId
          ? { ...incoming, matchPriority: 2 }
          : null;
      },
      resolveCommandConversation: (params) => {
        for (const candidate of [params.originatingTo, params.commandTo, params.fallbackTo]) {
          if (!candidate) {
            continue;
          }
          const ref = resolveTelegramConversationRef({ to: candidate, threadId: params.threadId });
          const chatId = ref && normalizeTelegramChatId(ref.chatId);
          if (!chatId) {
            continue;
          }
          const conversationId = buildTelegramConversationId({ chatId, thread: ref.thread });
          if (conversationId !== chatId || !chatId.startsWith("-")) {
            return { conversationId, parentConversationId: chatId };
          }
        }
        return null;
      },
    },
    conversationBindings: {
      supportsCurrentConversationBinding: true,
      bindingStore: "adapter",
      defaultTopLevelPlacement: "current",
      resolveConversationRef: ({ accountId, conversationId, parentConversationId, threadId }) => {
        const target =
          (accountId && telegramBindingPeer(conversationId, accountId)) || conversationId;
        return resolveTelegramInboundConversation({
          to: target,
          conversationId: target,
          parentConversationId,
          threadId: threadId ?? undefined,
        });
      },
      buildBoundReplyPayload: ({ operation, conversation }) =>
        operation === "acp-spawn" && conversation.conversationId.includes(":topic:")
          ? { delivery: { pin: { enabled: true, notify: false } } }
          : null,
      shouldStripThreadFromAnnounceOrigin: (params) => {
        const requesterChannel = normalizeOptionalLowercaseString(params.requester.channel);
        if (requesterChannel && requesterChannel !== "telegram") {
          return true;
        }
        const requesterTo = params.requester.to?.trim();
        if (!requesterTo) {
          return false;
        }
        if (!requesterChannel && !requesterTo.startsWith("telegram:")) {
          return true;
        }
        const requesterTarget = parseTelegramTarget(requesterTo);
        if (requesterTarget.chatType !== "group") {
          return true;
        }
        const entryTo = params.entry.to?.trim();
        if (!entryTo) {
          return false;
        }
        const entryTarget = parseTelegramTarget(entryTo);
        return entryTarget.chatId !== requesterTarget.chatId;
      },
      ...telegramThreadBindingSupport,
    },
    groups: {
      resolveRequireMention: resolveTelegramGroupRequireMention,
      resolveToolPolicy: resolveTelegramGroupToolPolicy,
    },
    agentPrompt: telegramAgentPrompt,
    messaging: {
      defaultMarkdownTableMode: "block",
      targetPrefixes: ["telegram", "tg"],
      prepareConversationRouteOwnersAsync: prepareTelegramConversationRouteOwnersAsync,
      captureBoundConversationPermissions: captureTelegramBoundConversationPermissions,
      prepareOutboundConversationPermissionKeys: prepareTelegramOutboundConversationPermissionKeys,
      normalizeTarget: normalizeTelegramMessagingTarget,
      ...telegramDirectMessaging,
      resolveInboundConversation: ({ to, conversationId, threadId }) =>
        resolveTelegramInboundConversation({ to, conversationId, threadId }),
      resolveDeliveryTarget: resolveTelegramDeliveryTarget,
      resolveSessionConversation: resolveTelegramSessionConversation,
      resolveSessionTarget: resolveTelegramSessionTarget,
      inferTargetChatType: ({ to }) => {
        const { chatType } = parseTelegramTarget(to);
        return chatType === "unknown" ? undefined : chatType;
      },
      preserveHeartbeatThreadIdForGroupRoute: true,
      formatTargetDisplay: ({ target, display, kind, threadId }) => {
        const formatted = display?.trim();
        if (formatted) {
          return formatted;
        }
        const trimmedTarget =
          threadId === undefined
            ? target.trim()
            : formatTelegramDeliveryTarget(target.trim(), parseTelegramThreadId(threadId));
        if (!trimmedTarget) {
          return trimmedTarget;
        }
        const withoutProvider = trimmedTarget.replace(/^(telegram|tg):/i, "");
        if (kind === "user" || /^user:/i.test(withoutProvider)) {
          return `@${withoutProvider.replace(/^user:/i, "")}`;
        }
        if (/^channel:/i.test(withoutProvider)) {
          return `#${withoutProvider.replace(/^channel:/i, "")}`;
        }
        return withoutProvider;
      },
      resolveOutboundSessionRoute: (params) => {
        const parsed = parseTelegramTarget(params.target);
        const chatId = parsed.chatId.trim();
        if (!chatId) {
          return null;
        }
        const { thread, threadId: deliveryThreadId } = resolveTelegramDeliveryRoute(
          parsed,
          params.threadId,
        );
        const resolvedThreadId = thread.id;
        const topicScope = thread.scope === "none" ? "forum" : thread.scope;
        const conversationId = buildTelegramConversationId({ chatId, thread });
        const resolvedKind = params.resolvedTarget?.kind;
        const isGroup =
          parsed.chatType === "group" ||
          (parsed.chatType === "unknown" && resolvedKind !== undefined && resolvedKind !== "user");
        const recipientSessionExact = /^-?\d+$/.test(chatId);
        const peerId = isGroup && resolvedThreadId ? conversationId : chatId;
        const peer: RoutePeer = {
          kind: isGroup ? "group" : "direct",
          id: peerId,
        };
        const accountId = params.accountId ?? resolveDefaultTelegramAccountId(params.cfg);
        const topicOwner = (botUserId?: number) =>
          telegramTopicOwnerId(
            thread.scope,
            telegramApiEndpointId(mergeTelegramAccountConfig(params.cfg, accountId).apiRoot),
            botUserId,
          );
        const baseRoute = buildChannelOutboundSessionRoute({
          cfg: params.cfg,
          agentId: params.agentId,
          channel: "telegram",
          accountId,
          recipientSessionExact,
          peer,
          chatType: isGroup ? ("group" as const) : ("direct" as const),
          from: isGroup
            ? `telegram:group:${peerId}`
            : resolvedThreadId
              ? `telegram:${conversationId}`
              : `telegram:${chatId}`,
          to:
            parsed.chatType === "group"
              ? buildTelegramRoutingTarget(chatId, thread)
              : `telegram:${conversationId}`,
          ...(isGroup && resolvedThreadId !== undefined ? { threadId: deliveryThreadId } : {}),
        });
        if (isGroup) {
          if (thread.scope !== "forum" || resolvedThreadId === undefined) {
            return baseRoute;
          }
          // Returning to the public endpoint must drop a previous proxy's namespace.
          return { ...baseRoute, threadOwnerId: topicOwner() ?? null };
        }
        const inboundBaseSessionKey = resolveTelegramOutboundDirectBaseSessionKey({
          cfg: params.cfg,
          route: { agentId: params.agentId, accountId, sessionKey: baseRoute.sessionKey },
          chatId,
          threadSpec: thread,
        });
        const directBaseRoute = {
          ...baseRoute,
          sessionKey: inboundBaseSessionKey,
          baseSessionKey: inboundBaseSessionKey,
        };
        const canonicalThreadId =
          resolvedThreadId !== undefined
            ? topicScope === "direct-messages"
              ? buildTelegramConversationId({
                  chatId,
                  thread: { id: resolvedThreadId, scope: topicScope },
                })
              : `${chatId}:${resolvedThreadId}`
            : undefined;
        const route = buildThreadAwareOutboundSessionRoute({
          route: directBaseRoute,
          threadId: canonicalThreadId,
          currentSessionKey: params.currentSessionKey,
          precedence: ["threadId", "currentSession"],
          canRecoverCurrentThread: ({ route: routeLocal }) =>
            routeLocal.chatType !== "direct" || (params.cfg.session?.dmScope ?? "main") !== "main",
        });
        const routeThreadId = resolveTelegramNativeTopicThreadId(route.threadId, resolvedThreadId);
        // A bare reply ID or a recovered session suffix cannot prove a DM topic.
        // Directory listings already carry one owner snapshot for the whole batch.
        const botUserId =
          thread.scope === "dm" &&
          matchesTelegramTopicAddress(parsed, thread.id) &&
          params.resolvedTarget?.source !== "directory"
            ? resolveTelegramAccountBotId(params.cfg, accountId, "inspect")
            : undefined;
        return {
          ...route,
          ...(botUserId ? { threadOwnerId: topicOwner(botUserId) } : {}),
          ...(routeThreadId !== undefined ? { threadId: deliveryThreadId ?? routeThreadId } : {}),
          from:
            routeThreadId !== undefined
              ? buildTelegramRoutingTarget(chatId, {
                  id: Number(routeThreadId),
                  scope: topicScope,
                })
              : `telegram:${chatId}`,
        };
      },
      targetResolver: {
        looksLikeId: looksLikeTelegramTargetId,
        hint: "<chatId>",
        reservedLiterals: ["current", "self", "this", "me"],
      },
    },
    resolver: {
      resolveTargets: async (params) => {
        const unresolved = (input: string, note: string) => ({
          input,
          resolved: false as const,
          note,
        });
        if (params.kind !== "user") {
          return params.inputs.map((input) =>
            unresolved(
              input,
              "Telegram runtime target resolution only supports usernames for direct-message lookups.",
            ),
          );
        }
        const account = resolveTelegramAccount({
          cfg: params.cfg,
          accountId: params.accountId,
        });
        const token = account.token.trim();
        if (!token) {
          return params.inputs.map((input) =>
            unresolved(input, "Telegram bot token is required to resolve @username targets."),
          );
        }
        return await Promise.all(
          params.inputs.map(async (input) => {
            const trimmed = input.trim();
            if (!trimmed) {
              return unresolved(input, "Telegram target is required.");
            }
            const normalized = trimmed.startsWith("@") ? trimmed : `@${trimmed}`;
            try {
              const id = await lookupTelegramChatId({
                token,
                chatId: normalized,
                proxyUrl: account.config.proxy,
                apiRoot: account.config.apiRoot,
                network: account.config.network,
              });
              if (!id) {
                return unresolved(
                  input,
                  "Telegram username could not be resolved by the configured bot.",
                );
              }
              return {
                input,
                resolved: true as const,
                id,
                name: normalized,
              };
            } catch (error) {
              return unresolved(input, formatErrorMessage(error));
            }
          }),
        );
      },
    },
    lifecycle: {
      onAccountConfigChanged: async ({ prevCfg, nextCfg, accountId }) => {
        const rotated = await releaseRotatedTelegramAccountThrottler(prevCfg, nextCfg, accountId);
        if (rotated) {
          await deleteStartupBotInfoCache(accountId);
        }
      },
      onAccountRemoved: async ({ accountId, prevCfg }) => {
        const { deleteTelegramUpdateOffset } = await loadTelegramUpdateOffsetRuntime();
        await Promise.all([
          deleteTelegramUpdateOffset({ accountId }),
          deleteStartupBotInfoCache(accountId),
        ]);
        await releaseRemovedTelegramAccountThrottler(prevCfg, accountId);
      },
    },
    heartbeat: {
      sendTypingGuarded: ({ signal, assertPlatformSendAuthorized, ...params }) =>
        sendTelegramHeartbeatTyping(params, { signal, assertPlatformSendAuthorized }),
      sendTyping: sendTelegramHeartbeatTyping,
    },
    approvalCapability: {
      ...telegramApprovalCapability,
      render: {
        exec: {
          buildPendingPayload: buildTelegramExecApprovalPendingPayload,
        },
      },
    },
    directory: createChannelDirectoryAdapter({
      listPeers: async (params) => listTelegramDirectoryPeersFromConfig(params),
      listGroups: listTelegramDirectoryGroupsFromConfig,
      listGroupsLive: listTelegramDirectoryGroupsLive,
      prepareThreadListing: async (params) => {
        const { prepareTelegramThreadListing } = await import("./thread-directory.js");
        return prepareTelegramThreadListing(params);
      },
      acknowledgeThreadNotice: async (params) => {
        const { acknowledgeTelegramThreadNotice } = await import("./thread-directory.js");
        return acknowledgeTelegramThreadNotice(params);
      },
    }),
    actions: telegramMessageActions,
    message: telegramMessageAdapter,
    status: createComputedAccountStatusAdapter<ResolvedTelegramAccount, TelegramProbe>({
      defaultRuntime: createDefaultChannelRuntimeState(DEFAULT_ACCOUNT_ID),
      collectStatusIssues: collectTelegramStatusIssues,
      buildChannelSummary: ({ snapshot }) => buildTokenChannelStatusSummary(snapshot),
      probeAccount: async ({ account, timeoutMs }) =>
        probeModule.probeTelegram(account.token, timeoutMs, {
          accountId: account.accountId,
          proxyUrl: account.config.proxy,
          network: account.config.network,
          apiRoot: account.config.apiRoot,
          includeWebhookInfo: Boolean(account.config.webhookUrl),
        }),
      formatCapabilitiesProbe: ({ probe }) => {
        const lines = [];
        if (probe?.bot?.username) {
          const botId = probe.bot.id ? ` (${probe.bot.id})` : "";
          lines.push({ text: `Bot: @${probe.bot.username}${botId}` });
        }
        const flags = Object.entries({
          joinGroups: probe?.bot?.canJoinGroups,
          readAllGroupMessages: probe?.bot?.canReadAllGroupMessages,
          inlineQueries: probe?.bot?.supportsInlineQueries,
        }).flatMap(([name, value]) => (typeof value === "boolean" ? [`${name}=${value}`] : []));
        if (flags.length > 0) {
          lines.push({ text: `Flags: ${flags.join(" ")}` });
        }
        if (probe?.webhook?.url !== undefined) {
          lines.push({ text: `Webhook: ${probe.webhook.url || "none"}` });
        }
        return lines;
      },
      auditAccount: async ({ account, timeoutMs, probe, cfg }) => {
        const groups =
          resolveTelegramAccountConfig(cfg, account.accountId)?.groups ??
          cfg.channels?.telegram?.groups;
        const { groupIds, unresolvedGroups, hasWildcardUnmentionedGroups } =
          auditModule.collectTelegramUnmentionedGroupIds(groups);
        if (!groupIds.length && unresolvedGroups === 0 && !hasWildcardUnmentionedGroups) {
          return undefined;
        }
        const botId = probe?.ok && probe.bot?.id != null ? probe.bot.id : null;
        if (!botId) {
          return {
            ok: unresolvedGroups === 0 && !hasWildcardUnmentionedGroups,
            checkedGroups: 0,
            unresolvedGroups,
            hasWildcardUnmentionedGroups,
            groups: [],
            elapsedMs: 0,
          };
        }
        const audit = await auditModule.auditTelegramGroupMembership({
          token: account.token,
          botId,
          groupIds,
          proxyUrl: account.config.proxy,
          network: account.config.network,
          apiRoot: account.config.apiRoot,
          timeoutMs,
        });
        return { ...audit, unresolvedGroups, hasWildcardUnmentionedGroups };
      },
      resolveAccountSnapshot: ({ account, cfg, runtime, audit }) => {
        const inspected = inspectTelegramAccount({ cfg, accountId: account.accountId });
        return {
          accountId: account.accountId,
          name: account.name,
          enabled: account.enabled,
          configured: inspected.configured,
          extra: {
            ...projectCredentialSnapshotFields(account),
            lastError: runtime?.lastError ?? inspected.stateReason ?? null,
            mode: runtime?.mode ?? inspected.mode,
            audit,
            allowUnmentionedGroups: inspected.allowUnmentionedGroups,
          },
        };
      },
    }),
    gateway: {
      startAccount: async (ctx) => {
        const account = ctx.account;
        const ownerAgentId = resolveAgentRoute({
          cfg: ctx.cfg,
          channel: "telegram",
          accountId: account.accountId,
        }).agentId;
        const setStatus = createAccountStatusSink({
          accountId: account.accountId,
          setStatus: ctx.setStatus,
        });
        const ownerAccountId = findTelegramTokenOwnerAccountId({
          cfg: ctx.cfg,
          accountId: account.accountId,
        });
        if (ownerAccountId) {
          const reason = formatDuplicateTelegramTokenReason({
            accountId: account.accountId,
            ownerAccountId,
          });
          ctx.log?.error?.(`[${account.accountId}] ${reason}`);
          throw new Error(reason);
        }
        const token = (account.token ?? "").trim();
        let telegramBotLabel = "";
        let unauthorizedTokenReason: string | null = null;
        let botInfo: TelegramBotInfo | undefined;
        const accessBotInfoCache = async <T>(
          operation: "read" | "write",
          access: () => Promise<T>,
        ): Promise<T | undefined> => {
          try {
            return await access();
          } catch (err) {
            if (getTelegramRuntime().logging.shouldLogVerbose()) {
              ctx.log?.debug?.(
                `[${account.accountId}] bot info cache ${operation} failed: ${String(err)}`,
              );
            }
            return undefined;
          }
        };
        const restoreCachedBotInfo = async () => {
          botInfo = await accessBotInfoCache(
            "read",
            async () =>
              (await readCachedTelegramBotInfo({ accountId: account.accountId, botToken: token }))
                ?.botInfo,
          );
          const username = botInfo?.username?.trim();
          if (username) {
            telegramBotLabel = ` (@${username})`;
          }
        };
        try {
          const probe = await withTelegramStartupProbeSlot(ctx.abortSignal, () =>
            probeModule.probeTelegram(token, resolveTelegramStartupProbeTimeoutMs(undefined), {
              accountId: account.accountId,
              proxyUrl: account.config.proxy,
              network: account.config.network,
              apiRoot: account.config.apiRoot,
              includeWebhookInfo: false,
              abortSignal: ctx.abortSignal,
            }),
          );
          const username = probe.ok ? probe.bot?.username?.trim() : null;
          if (username) {
            telegramBotLabel = ` (@${username})`;
          }
          const probedBotInfo = probe.ok ? probe.botInfo : undefined;
          botInfo = probedBotInfo;
          if (probedBotInfo) {
            await accessBotInfoCache("write", () =>
              writeCachedTelegramBotInfo({
                accountId: account.accountId,
                botToken: token,
                botInfo: probedBotInfo,
              }),
            );
          }
          if (!probe.ok && (probe.status === 401 || probe.status === 404)) {
            await deleteStartupBotInfoCache(account.accountId);
            unauthorizedTokenReason = formatTelegramUnauthorizedTokenError(account, probe.status);
          } else if (!probe.ok) {
            await restoreCachedBotInfo();
          }
        } catch (err) {
          if (ctx.abortSignal.aborted) {
            return;
          }
          if (getTelegramRuntime().logging.shouldLogVerbose()) {
            ctx.log?.debug?.(`[${account.accountId}] bot check failed: ${String(err)}`);
          }
          await restoreCachedBotInfo();
        }
        if (unauthorizedTokenReason) {
          ctx.log?.error?.(`[${account.accountId}] ${unauthorizedTokenReason}`);
          setStatus(channelBlockedPatch(unauthorizedTokenReason));
          throw new Error(unauthorizedTokenReason);
        }
        ctx.log?.info(`[${account.accountId}] starting provider${telegramBotLabel}`);
        await monitorModule.monitorTelegramProvider({
          token,
          accountId: account.accountId,
          ownerAgentId,
          config: ctx.cfg,
          runtime: ctx.runtime,
          channelRuntime: ctx.channelRuntime,
          abortSignal: ctx.abortSignal,
          useWebhook: Boolean(account.config.webhookUrl),
          webhookUrl: account.config.webhookUrl,
          webhookSecret: account.config.webhookSecret,
          webhookPath: account.config.webhookPath,
          legacyWebhook: account.config.legacyWebhook,
          webhookCertPath: account.config.webhookCertPath,
          botInfo,
          setStatus,
        });
      },
      stopAccount: async ({ account, accountId, log }) => {
        const token = (account.token ?? "").trim();
        if (token) {
          await releaseStoppedTelegramAccountResources({ token, accountId, log });
        }
      },
      logoutAccount: async ({ accountId, cfg }) => {
        const envToken = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? "";
        const { nextConfig, changed, cleared } = clearAccountFieldsFromConfigSection({
          cfg,
          sectionKey: "telegram",
          accountId,
          fields: ["botToken"],
        });
        const resolved = resolveTelegramAccount({
          cfg: nextConfig,
          accountId,
        });
        const loggedOut = resolved.tokenSource === "none";
        if (changed) {
          await getTelegramRuntime().config.replaceConfigFile({
            nextConfig,
            afterWrite: { mode: "auto" },
          });
        }
        if (cleared || loggedOut) {
          await deleteStartupBotInfoCache(accountId);
        }
        return { cleared, envToken: Boolean(envToken), loggedOut };
      },
    },
  },
  pairing: {
    text: {
      idLabel: "telegramUserId",
      message: PAIRING_APPROVED_MESSAGE,
      normalizeAllowEntry: createPairingPrefixStripper(/^(telegram|tg):/i),
      notify: async ({ cfg, id, message, accountId }) => {
        const { token } = resolveTelegramToken(cfg, { accountId });
        if (!token) {
          throw new Error("telegram token not configured");
        }
        const send = await resolveTelegramSend();
        await send(id, message, { cfg, token, accountId });
      },
    },
  },
  security: telegramSecurityAdapter,
  threading: {
    operations: telegramThreadOperations,
    discovery: { source: "known", scope: "parent" },
    threadAddressing: "address",
    getThreadPreviewWarning: ({ to, threadId }) =>
      pendingTelegramThreadTarget(to, threadId)
        ? "Telegram has not verified that the username matches the topic's chat. Use the numeric chat ID to check it before sending."
        : undefined,
    prepareThreadUpload: async ({ to, threadId, ...params }) => {
      const pending = pendingTelegramThreadTarget(to, threadId);
      if (!pending) {
        return undefined;
      }
      const { prepareTelegramThreadUpload } = await loadTelegramSendModule();
      return prepareTelegramThreadUpload({ ...params, ...pending });
    },
    matchesToolContextTarget: matchesTelegramToolContextTarget,
    resolveReplyToMode: ({ cfg, accountId }) =>
      resolveTelegramConfigAccessorAccount({ cfg, accountId }).config.replyToMode ?? "off",
    buildToolContext: buildTelegramThreadingToolContext,
    deliveryThreadIds: {
      send: readTelegramDeliveryThreadId,
      poll: readTelegramDeliveryThreadId,
      sticker: readTelegramThreadId,
      "topic-edit": readTelegramTopicEditThreadId,
      ...Object.fromEntries(
        ([...TELEGRAM_THREAD_CONTROLS, "thread-delete"] as const).map((action) => [
          action,
          (args: Record<string, unknown>) => readTelegramThreadControlTarget(args, action).threadId,
        ]),
      ),
    },
    resolveAutoThreadId: resolveTelegramAutoThreadId,
    resolveCurrentChannelId: ({ to, threadId }) =>
      threadId == null ? to : formatTelegramDeliveryTarget(to, parseTelegramThreadId(threadId)),
  },
  outbound: telegramChannelOutbound,
});
