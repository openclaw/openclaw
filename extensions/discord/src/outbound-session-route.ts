import { ChannelType, type APIChannel } from "discord-api-types/v10";
import { buildThreadAwareOutboundSessionRoute } from "openclaw/plugin-sdk/channel-core";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { buildOutboundBaseSessionKey, type RoutePeer } from "openclaw/plugin-sdk/routing";
import { createDiscordClient } from "./client.js";
import {
  lookupDiscordDmRecipient,
  rememberDiscordDmChannel,
  type DiscordDmChannelCacheScope,
} from "./dm-channel-cache.js";
import { getChannel } from "./internal/api.messages.js";
import { parseDiscordTarget } from "./target-parsing.js";

export type ResolveDiscordOutboundSessionRouteParams = {
  cfg: OpenClawConfig;
  agentId: string;
  accountId?: string | null;
  target: string;
  resolvedTarget?: { kind: string; source?: "normalized" | "directory" };
  replyToId?: string | null;
  threadId?: string | number | null;
  assertDirectAdapterHandoff?: () => void;
  fetchChannel?: (channelId: string) => Promise<APIChannel | undefined>;
};

async function resolveDmRecipientId(
  params: ResolveDiscordOutboundSessionRouteParams,
  channelId: string,
): Promise<string | null> {
  try {
    params.assertDirectAdapterHandoff?.();
  } catch {
    return null;
  }
  let scope: DiscordDmChannelCacheScope | undefined;
  let fetchChannel = params.fetchChannel;
  if (!fetchChannel) {
    let client: ReturnType<typeof createDiscordClient>;
    try {
      client = createDiscordClient({
        cfg: params.cfg,
        accountId: params.accountId ?? undefined,
      });
    } catch {
      return null;
    }
    scope = { accountId: client.account.accountId, token: client.token };
    const cached = lookupDiscordDmRecipient(scope, channelId);
    if (cached !== undefined) {
      return cached;
    }
    fetchChannel = async (id) => await getChannel(client.rest, id);
  }
  let channel: APIChannel | undefined;
  try {
    channel = await fetchChannel(channelId);
  } catch {
    return null;
  }
  if (!channel) {
    return null;
  }
  const recipients =
    channel.type === ChannelType.DM && !("guild_id" in channel && channel.guild_id)
      ? (channel.recipients ?? [])
      : [];
  const recipientId =
    recipients.length === 1 && /^\d+$/.test(recipients[0]?.id ?? "")
      ? (recipients[0]?.id ?? null)
      : null;
  if (scope) {
    rememberDiscordDmChannel(scope, channelId, recipientId);
  }
  return recipientId;
}

export async function resolveDiscordOutboundSessionRoute(
  params: ResolveDiscordOutboundSessionRouteParams,
) {
  const parsed = parseDiscordTarget(params.target, {
    defaultKind: resolveDiscordOutboundTargetKindHint(params),
  });
  if (!parsed) {
    return null;
  }
  const explicitThreadId = params.threadId == null ? undefined : String(params.threadId).trim();
  let peerId = explicitThreadId || parsed.id;
  let isDm = parsed.kind === "user" && !explicitThreadId;
  if (
    !isDm &&
    !explicitThreadId &&
    params.resolvedTarget?.source !== "directory" &&
    /^\d+$/.test(parsed.id)
  ) {
    const recipientId = await resolveDmRecipientId(params, parsed.id);
    if (recipientId) {
      peerId = recipientId;
      isDm = true;
    }
  }
  const recipientSessionExact = /^\d+$/.test(peerId);
  const peer: RoutePeer = {
    kind: isDm ? "direct" : "channel",
    id: peerId,
  };
  const baseSessionKey = buildOutboundBaseSessionKey({
    cfg: params.cfg,
    agentId: params.agentId,
    channel: "discord",
    accountId: params.accountId,
    peer,
  });
  return buildThreadAwareOutboundSessionRoute({
    route: {
      sessionKey: baseSessionKey,
      baseSessionKey,
      recipientSessionExact,
      peer,
      chatType: isDm ? ("direct" as const) : ("channel" as const),
      from: isDm ? `discord:${peerId}` : `discord:channel:${peerId}`,
      to: isDm ? `user:${peerId}` : `channel:${peerId}`,
    },
    threadId: params.threadId,
    precedence: ["threadId"],
    useSuffix: false,
  });
}

function resolveDiscordOutboundTargetKindHint(params: {
  target: string;
  resolvedTarget?: { kind: string };
}): "user" | "channel" {
  const resolvedKind = params.resolvedTarget?.kind;
  if (resolvedKind === "user") {
    return "user";
  }
  if (resolvedKind === "group" || resolvedKind === "channel") {
    return "channel";
  }

  return /^(user:|discord:|@|<@!?)/i.test(params.target.trim()) ? "user" : "channel";
}

export async function buildDiscordDmTranscriptRoute(params: {
  cfg: OpenClawConfig;
  agentId: string;
  accountId?: string | null;
  userId: string;
  sessionKey: string;
}) {
  const route = await resolveDiscordOutboundSessionRoute({
    cfg: params.cfg,
    agentId: params.agentId,
    accountId: params.accountId,
    target: `user:${params.userId}`,
  });
  if (!route) {
    return undefined;
  }
  return { ...route, sessionKey: params.sessionKey, baseSessionKey: params.sessionKey };
}
