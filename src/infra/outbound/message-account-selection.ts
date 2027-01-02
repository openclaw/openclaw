import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isChannelAccountExplicitlyDisabled } from "../../channels/account-config-enabled.js";
import {
  channelHasConfiguredState,
  resolveChannelAccount,
} from "../../channels/account-resolution.js";
import { resolveChannelAccountEnabled } from "../../channels/account-summary.js";
import { resolveChannelDefaultAccountId } from "../../channels/plugins/helpers.js";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import type { AnyChannelPlugin as ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import type { ChannelId, ChannelMessageActionName } from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { normalizeOptionalAccountId } from "../../routing/account-id.js";
import { assertSecretOwnerAvailable } from "../../secrets/runtime-degraded-state.js";
import { isAccountEnabled } from "../../shared/account-enabled.js";
import { readTrimmedStringAlias } from "../../utils/string-readers.js";
import { resolveOutboundChannelPlugin } from "./channel-resolution.js";
import { isConfiguredChannel } from "./channel-selection.js";
import { MessageActionDeniedError } from "./message-action-denial.js";
import { resolveMessageAgentBinding } from "./message-agent-binding.js";
import { listRuntimeVisibleChannelPlugins } from "./runtime-visible-channels.js";

export type MessageBroadcastAccountPlan = {
  accountId: string;
  candidateChannels: ChannelId[];
  secretChannels: ChannelId[];
};

export function resolveMessageActionAccountSelection(params: {
  cfg: OpenClawConfig;
  channel: ChannelId;
  plugin: ChannelPlugin;
  action: ChannelMessageActionName;
  args: Record<string, unknown>;
  accountId?: string | null;
  inheritedAccountId?: string | null;
  agentId?: string;
  hasGateway: boolean;
  gatewayOwnedDelivery?: boolean;
}) {
  const { cfg, channel, plugin, action, args, agentId } = params;
  const delegatesActionToGateway =
    params.hasGateway && plugin.actions?.resolveExecutionMode?.({ action, args }) === "gateway";
  const selectsLocalSendAccount =
    action === "send" &&
    !delegatesActionToGateway &&
    (plugin.outbound?.deliveryMode !== "gateway" || params.gatewayOwnedDelivery === true);
  let accountId = params.accountId;
  const inheritedAccountId = normalizeOptionalAccountId(params.inheritedAccountId);
  if (
    !accountId &&
    selectsLocalSendAccount &&
    inheritedAccountId &&
    plugin.config
      .listAccountIds(cfg)
      .some((candidate) => normalizeOptionalAccountId(candidate) === inheritedAccountId) &&
    !isChannelAccountExplicitlyDisabled({ cfg, channel, accountId: inheritedAccountId })
  ) {
    accountId = inheritedAccountId;
  }
  if (!accountId && agentId) {
    accountId = resolveMessageAgentBinding(
      cfg,
      agentId,
      channel,
      plugin,
      readTrimmedStringAlias(args, ["to", "channelId"]),
    );
  }
  if (!accountId && selectsLocalSendAccount) {
    accountId = resolveChannelDefaultAccountId({ plugin, cfg });
  }
  return { accountId, delegatesActionToGateway };
}

export async function validateExplicitMessageAccountSelection(params: {
  cfg: OpenClawConfig;
  channel?: string | null;
  accountId?: unknown;
  plugin?: ChannelPlugin;
  checkResolvedAccount?: boolean;
}): Promise<string | undefined> {
  const rawAccountId = normalizeOptionalString(params.accountId);
  if (!rawAccountId) {
    return undefined;
  }
  const accountId = normalizeOptionalAccountId(rawAccountId);
  if (!accountId) {
    throw new MessageActionDeniedError(
      `Invalid account ID "${rawAccountId}".`,
      "message_account_invalid",
      "message-account:valid",
    );
  }
  const channel = normalizeOptionalString(params.channel);
  if (!channel) {
    return accountId;
  }
  const plugin =
    params.plugin ??
    resolveOutboundChannelPlugin({
      channel,
      cfg: params.cfg,
    }) ??
    getChannelPlugin(channel);
  if (!plugin) {
    return accountId;
  }
  let listedAccountId = plugin.config
    .listAccountIds(params.cfg)
    .find((candidate) => normalizeOptionalAccountId(candidate) === accountId);
  if (!listedAccountId) {
    const defaultAccountId = resolveChannelDefaultAccountId({ plugin, cfg: params.cfg });
    if (normalizeOptionalAccountId(defaultAccountId) === accountId) {
      listedAccountId = defaultAccountId;
    }
  }
  if (!listedAccountId) {
    throw new MessageActionDeniedError(
      `Unknown account "${rawAccountId}" for channel ${channel}.`,
      "message_account_unknown",
      "message-account:known",
    );
  }
  const assertAccountEnabled = (isResolvedEnabled?: () => boolean) => {
    if (
      isChannelAccountExplicitlyDisabled({
        cfg: params.cfg,
        channel: plugin.id,
        accountId: listedAccountId,
      }) ||
      (isResolvedEnabled && !isResolvedEnabled())
    ) {
      throw new MessageActionDeniedError(
        `Account "${listedAccountId}" for channel ${channel} is disabled.`,
        "message_account_disabled",
        "message-account:enabled",
      );
    }
  };
  assertAccountEnabled();
  if (params.checkResolvedAccount !== false) {
    assertSecretOwnerAvailable("account", `${plugin.id}:${accountId}`);
    const account = await resolveChannelAccount({ plugin, cfg: params.cfg, accountId });
    assertSecretOwnerAvailable("account", `${plugin.id}:${accountId}`);
    assertAccountEnabled(() => resolveChannelAccountEnabled({ plugin, account, cfg: params.cfg }));
  }
  return accountId;
}

export async function isPotentialConfiguredMessageChannel(params: {
  cfg: OpenClawConfig;
  plugin: ChannelPlugin;
}): Promise<boolean> {
  const channelConfig = (params.cfg.channels as Record<string, unknown> | undefined)?.[
    params.plugin.id
  ];
  if (!Array.isArray(channelConfig) && !isAccountEnabled(channelConfig)) {
    return false;
  }
  if (isConfiguredChannel(params.cfg, params.plugin.id)) {
    return true;
  }
  try {
    return (
      (await channelHasConfiguredState({
        plugin: params.plugin,
        cfg: params.cfg,
        env: process.env,
      })) === true
    );
  } catch {
    return false;
  }
}

export async function resolveMessageBroadcastAccountPlan(params: {
  cfg: OpenClawConfig;
  accountId: unknown;
}): Promise<MessageBroadcastAccountPlan | undefined> {
  const accountId = await validateExplicitMessageAccountSelection({
    cfg: params.cfg,
    accountId: params.accountId,
    checkResolvedAccount: false,
  });
  if (!accountId) {
    return undefined;
  }

  const candidatePlugins: ChannelPlugin[] = [];
  for (const plugin of listRuntimeVisibleChannelPlugins()) {
    if (
      resolveOutboundChannelPlugin({ channel: plugin.id, cfg: params.cfg }) &&
      (await isPotentialConfiguredMessageChannel({ cfg: params.cfg, plugin }))
    ) {
      candidatePlugins.push(plugin);
    }
  }
  const secretChannels: ChannelId[] = [];
  for (const plugin of candidatePlugins) {
    try {
      await validateExplicitMessageAccountSelection({
        cfg: params.cfg,
        channel: plugin.id,
        accountId,
        plugin,
        checkResolvedAccount: false,
      });
      const inspection = plugin.config.inspectAccount?.(params.cfg, accountId);
      const account =
        inspection ?? (await resolveChannelAccount({ plugin, cfg: params.cfg, accountId }));
      const enabled =
        account !== undefined &&
        (inspection != null
          ? isAccountEnabled(inspection)
          : resolveChannelAccountEnabled({ plugin, account, cfg: params.cfg }));
      if (enabled) {
        secretChannels.push(plugin.id);
      }
    } catch {}
  }

  return {
    accountId,
    candidateChannels: candidatePlugins.map((plugin) => plugin.id),
    secretChannels,
  };
}
