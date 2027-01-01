import { resolveCommandAuthorizedFromAuthorizers } from "openclaw/plugin-sdk/command-auth-native";
import { isDangerousNameMatchingEnabled } from "openclaw/plugin-sdk/dangerous-name-runtime";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { resolveOpenProviderRuntimeGroupPolicy } from "openclaw/plugin-sdk/runtime-group-policy";
import { hasUnresolvedDiscordChannelName } from "../channel-policy-state.js";
import { resolveDiscordPolicyScope } from "../group-policy.js";
import {
  replyUnavailableComponentInteraction,
  resolveDiscordChannelContext,
} from "./agent-components-context.js";
import { resolveInteractionContextWithDmAuth } from "./agent-components-dm-auth.js";
import { resolveAgentComponentPolicyContext } from "./agent-components-live-policy.js";
import type {
  AgentComponentContext,
  AgentComponentInteraction,
  DiscordUser,
} from "./agent-components.types.js";
import {
  normalizeDiscordAllowList,
  normalizeDiscordSlug,
  resolveDiscordAllowListMatch,
  resolveDiscordChannelConfig,
  resolveDiscordChannelConfigWithFallback,
  resolveDiscordChannelPolicyCommandAuthorizer,
  resolveDiscordGuildEntry,
  resolveDiscordMemberAccessState,
  resolveDiscordOwnerAccess,
} from "./allow-list.js";
import { formatDiscordUserTag } from "./format.js";
import { readWithinInteractionWait } from "./live-policy-interaction.js";
import { resolveDiscordChannelInfo } from "./message-channel-info.js";

function resolveComponentGuildContext(params: {
  ctx: AgentComponentContext;
  interaction: AgentComponentInteraction;
  channelId: string;
  rawGuildId: string | undefined;
}) {
  const guildInfo = resolveDiscordGuildEntry({
    guild: params.interaction.guild ?? undefined,
    guildId: params.rawGuildId,
    guildEntries: params.ctx.guildEntries,
  });
  const channelCtx = resolveDiscordChannelContext(params.interaction);
  const channelConfig = resolveDiscordChannelConfigWithFallback({
    guildInfo,
    channelId: params.channelId,
    channelName: channelCtx.channelName,
    channelSlug: channelCtx.channelSlug,
    parentId: channelCtx.parentId,
    parentName: channelCtx.parentName,
    parentSlug: channelCtx.parentSlug,
    scope: channelCtx.isThread ? "thread" : "channel",
  });
  const { groupPolicy } = resolveOpenProviderRuntimeGroupPolicy({
    providerConfigPresent: params.ctx.cfg.channels?.discord !== undefined,
    groupPolicy: params.ctx.discordConfig?.groupPolicy,
    defaultGroupPolicy: params.ctx.cfg.channels?.defaults?.groupPolicy,
  });
  return {
    guildInfo,
    channelCtx,
    channelConfig,
    groupPolicy,
    allowNameMatching: isDangerousNameMatchingEnabled(params.ctx.discordConfig),
  };
}

async function ensureGuildComponentMemberAllowed(params: {
  interaction: AgentComponentInteraction;
  guildInfo: ReturnType<typeof resolveDiscordGuildEntry>;
  rawGuildId: string | undefined;
  channelConfig: ReturnType<typeof resolveDiscordChannelConfigWithFallback>;
  user: DiscordUser;
  memberAllowed: boolean;
  componentLabel: string;
  unauthorizedReply: string;
  groupPolicy: "open" | "disabled" | "allowlist";
}) {
  const { interaction, guildInfo, channelConfig, user, componentLabel, unauthorizedReply } = params;

  if (!params.rawGuildId) {
    return true;
  }

  if (
    channelConfig?.enabled === false ||
    !resolveDiscordChannelPolicyCommandAuthorizer({
      groupPolicy: params.groupPolicy,
      guildInfo,
      channelConfig,
    }).allowed ||
    channelConfig?.allowed === false
  ) {
    await replyUnavailableComponentInteraction(interaction, unauthorizedReply);
    return false;
  }

  if (params.memberAllowed) {
    return true;
  }

  logVerbose(`agent ${componentLabel}: blocked user ${user.id} (not in users/roles allowlist)`);
  await replyUnavailableComponentInteraction(interaction, unauthorizedReply);
  return false;
}

export async function resolveAuthorizedComponentInteraction(params: {
  ctx: AgentComponentContext;
  interaction: AgentComponentInteraction;
  label: string;
  componentLabel: string;
  unauthorizedReply: string;
  allowedUsers?: string[];
}) {
  const ctx = await resolveAgentComponentPolicyContext(params);
  if (!ctx) {
    return null;
  }
  const interactionCtx = await resolveInteractionContextWithDmAuth({
    ctx,
    interaction: params.interaction,
    label: params.label,
    componentLabel: params.componentLabel,
  });
  if (!interactionCtx) {
    return null;
  }

  const guildContext = resolveComponentGuildContext({ ...params, ...interactionCtx, ctx });
  const { channelCtx, guildInfo, allowNameMatching } = guildContext;
  const sender = {
    id: interactionCtx.user.id,
    name: interactionCtx.user.username,
    tag: formatDiscordUserTag(interactionCtx.user),
  };
  const admitMember = async (channelConfig: typeof guildContext.channelConfig) => {
    const access = resolveDiscordMemberAccessState({
      channelConfig,
      guildInfo,
      memberRoleIds: interactionCtx.memberRoleIds,
      sender,
      allowNameMatching,
    });
    const allowed = await ensureGuildComponentMemberAllowed({
      ...params,
      ...interactionCtx,
      ...guildContext,
      groupPolicy: guildContext.groupPolicy,
      channelConfig,
      memberAllowed: access.memberAllowed,
    });
    return allowed ? access : null;
  };
  const member = await admitMember(guildContext.channelConfig);
  if (!member) {
    return null;
  }
  let { parentName } = channelCtx;
  const { isThread, parentId } = channelCtx;
  if (
    isThread &&
    !parentName &&
    guildContext.channelConfig?.matchSource === "wildcard" &&
    hasUnresolvedDiscordChannelName(ctx.accountId, guildInfo?.channels)
  ) {
    const { client } = params.interaction;
    const parent =
      parentId &&
      (await readWithinInteractionWait(
        async () =>
          (await resolveDiscordChannelInfo(client, parentId)) ??
          resolveDiscordChannelInfo(client, parentId),
        ctx.cfg,
      ));
    parentName = (parent && parent.name) || undefined;
    if (!parentName) {
      const notice = "Could not load this thread's channel. Try this interaction again.";
      await replyUnavailableComponentInteraction(params.interaction, notice);
      return null;
    }
  }
  if (parentName) {
    const findKey = (groupChannel: string) =>
      resolveDiscordPolicyScope({
        cfg: ctx.cfg,
        accountId: ctx.accountId,
        groupId: interactionCtx.channelId,
        groupParentId: parentId,
        groupChannel,
        groupSpace: guildInfo?.id,
      }).channelKey;
    const channelKey = findKey(parentName) ?? findKey(normalizeDiscordSlug(parentName));
    if (channelKey) {
      const rule = resolveDiscordChannelConfig({
        guildInfo,
        channelId: channelKey,
        channelSlug: "",
      });
      if (!(await admitMember(rule))) {
        return null;
      }
      parentName = channelKey;
    }
  }
  const owner = resolveDiscordOwnerAccess({ allowFrom: ctx.allowFrom, sender, allowNameMatching });
  const commandAuthorized =
    interactionCtx.isDirectMessage ||
    resolveCommandAuthorizedFromAuthorizers({
      useAccessGroups: true,
      authorizers: [
        { configured: owner.ownerAllowList != null, allowed: owner.ownerAllowed },
        { configured: member.hasAccessRestrictions, allowed: member.memberAllowed },
      ],
      modeWhenAccessGroupsOff: "configured",
    });

  if (ctx.isPolicyCurrent?.() === false) {
    await replyUnavailableComponentInteraction(
      params.interaction,
      "Access policy changed. Try this interaction again.",
    );
    return null;
  }
  const allowedUsers = normalizeDiscordAllowList(params.allowedUsers, ["discord:", "user:", "pk:"]);
  if (
    allowedUsers &&
    !resolveDiscordAllowListMatch({ allowList: allowedUsers, candidate: sender, allowNameMatching })
      .allowed
  ) {
    logVerbose(
      `discord component ${params.componentLabel}: blocked user ${sender.id} (not in allowedUsers)`,
    );
    await replyUnavailableComponentInteraction(params.interaction, params.unauthorizedReply);
    return null;
  }
  return {
    ctx,
    interactionCtx,
    channelCtx: { ...channelCtx, parentName },
    guildInfo: guildContext.guildInfo,
    channelConfig: guildContext.channelConfig,
    commandAuthorized,
    member,
  };
}
