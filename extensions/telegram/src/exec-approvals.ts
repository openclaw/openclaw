import { resolveApprovalApprovers } from "openclaw/plugin-sdk/approval-auth-runtime";
import {
  createChannelExecApprovalProfileAsync,
  isChannelExecApprovalClientEnabledFromConfig,
  isChannelExecApprovalTargetRecipient,
  matchesApprovalRequestFilters,
} from "openclaw/plugin-sdk/approval-client-runtime";
import { doesApprovalRequestSelectChannelAccountAsync } from "openclaw/plugin-sdk/approval-native-runtime";
import type {
  ExecApprovalRequest,
  PluginApprovalRequest,
  SystemAgentApprovalRequest,
} from "openclaw/plugin-sdk/approval-runtime";
import { resolveCommandOwnerEntries } from "openclaw/plugin-sdk/channel-config-helpers";
import type {
  OpenClawConfig,
  TelegramExecApprovalConfig,
} from "openclaw/plugin-sdk/config-contracts";
import { resolveDefaultTelegramAccountId, resolveTelegramAccount } from "./accounts.js";
import { normalizeTelegramChatId, resolveTelegramTargetChatType } from "./targets.js";

function normalizeTelegramDirectApproverId(value: string | number): string | undefined {
  const chatId = normalizeTelegramChatId(String(value));
  return chatId && !chatId.startsWith("-") ? chatId : undefined;
}

export function resolveTelegramExecApprovalConfig(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
}): TelegramExecApprovalConfig | undefined {
  const account = resolveTelegramAccount(params);
  const config = account.config.execApprovals;
  const enabled =
    account.enabled && account.tokenSource !== "none" ? (config?.enabled ?? "auto") : false;
  return {
    ...config,
    enabled,
  };
}

export function getTelegramExecApprovalApprovers(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
}): string[] {
  return resolveApprovalApprovers({
    explicit: resolveTelegramExecApprovalConfig(params)?.approvers,
    allowFrom: resolveCommandOwnerEntries({
      ...params,
      channelId: "telegram",
      accountId: params.accountId ?? resolveDefaultTelegramAccountId(params.cfg),
    }),
    normalizeApprover: normalizeTelegramDirectApproverId,
  });
}

export function isTelegramExecApprovalTargetRecipient(params: {
  cfg: OpenClawConfig;
  senderId?: string | null;
  accountId?: string | null;
}): boolean {
  return isChannelExecApprovalTargetRecipient({
    ...params,
    channel: "telegram",
    matchTarget: ({ target, normalizedSenderId }) => {
      const to = target.to ? normalizeTelegramDirectApproverId(target.to) : undefined;
      return to !== undefined && to === normalizedSenderId;
    },
  });
}

function isTelegramExecApprovalAccountEligible(params: {
  cfg: OpenClawConfig;
  accountId: string;
  request: ExecApprovalRequest | PluginApprovalRequest | SystemAgentApprovalRequest;
}): boolean {
  const account = resolveTelegramAccount(params);
  if (!account.enabled || account.tokenSource === "none") {
    return false;
  }
  const config = resolveTelegramExecApprovalConfig(params);
  return (
    isChannelExecApprovalClientEnabledFromConfig({
      enabled: config?.enabled,
      approverCount: getTelegramExecApprovalApprovers(params).length,
    }) &&
    matchesApprovalRequestFilters({
      request: params.request.request,
      agentFilter: config?.agentFilter,
      sessionFilter: config?.sessionFilter,
      fallbackAgentIdFromSessionKey: true,
    })
  );
}

async function matchesTelegramRequestAccount(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
  request: ExecApprovalRequest | PluginApprovalRequest | SystemAgentApprovalRequest;
}): Promise<boolean> {
  const accountId = params.accountId ?? resolveDefaultTelegramAccountId(params.cfg);
  return doesApprovalRequestSelectChannelAccountAsync({
    ...params,
    channel: "telegram",
    defaultAccountId: resolveDefaultTelegramAccountId(params.cfg),
    eligibleAccountIds: isTelegramExecApprovalAccountEligible({ ...params, accountId })
      ? [accountId]
      : [],
  });
}

const telegramExecApprovalProfile = createChannelExecApprovalProfileAsync({
  resolveConfig: resolveTelegramExecApprovalConfig,
  resolveApprovers: getTelegramExecApprovalApprovers,
  isTargetRecipient: isTelegramExecApprovalTargetRecipient,
  matchesRequestAccount: matchesTelegramRequestAccount,
  // Telegram session keys often carry the only stable agent ID for approval routing.
  fallbackAgentIdFromSessionKey: true,
  requireClientEnabledForLocalPromptSuppression: false,
});

export const isTelegramExecApprovalClientEnabled = telegramExecApprovalProfile.isClientEnabled;
export const isTelegramExecApprovalApprover = telegramExecApprovalProfile.isApprover;
export const isTelegramExecApprovalAuthorizedSender =
  telegramExecApprovalProfile.isAuthorizedSender;
export const resolveTelegramExecApprovalTarget = telegramExecApprovalProfile.resolveTarget;
export const shouldHandleTelegramExecApprovalRequest =
  telegramExecApprovalProfile.shouldHandleRequest;

export function shouldInjectTelegramExecApprovalButtons(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
  to: string;
}): boolean {
  if (!isTelegramExecApprovalClientEnabled(params)) {
    return false;
  }
  const target = resolveTelegramExecApprovalTarget(params);
  const chatType = resolveTelegramTargetChatType(params.to);
  return (
    target === "both" ||
    (chatType === "direct" && target === "dm") ||
    (chatType === "group" && target === "channel")
  );
}

export const shouldSuppressLocalTelegramExecApprovalPrompt =
  telegramExecApprovalProfile.shouldSuppressLocalPrompt;
export const isTelegramExecApprovalHandlerConfigured = telegramExecApprovalProfile.isClientEnabled;
