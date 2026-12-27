import { ChannelType, type APIChannel } from "discord-api-types/v10";
import { buildThreadAwareOutboundSessionRoute } from "openclaw/plugin-sdk/channel-core";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { buildOutboundBaseSessionKey, type RoutePeer } from "openclaw/plugin-sdk/routing";
import { createDiscordClient } from "./client.js";
import { getChannel } from "./internal/api.messages.js";
import { parseDiscordTarget } from "./target-parsing.js";

export type ResolveDiscordOutboundSessionRouteParams = {
  cfg: OpenClawConfig;
  agentId: string;
  accountId?: string | null;
  target: string;
  resolvedTarget?: { kind: string };
  replyToId?: string | null;
  threadId?: string | number | null;
  assertDirectAdapterHandoff?: () => void;
  fetchChannel?: (channelId: string) => Promise<APIChannel | undefined>;
};

const dmRecipientByChannel = new Map<string, string | null>();
const DM_RECIPIENT_CACHE_LIMIT = 1024;

async function resolveDmRecipientId(
  params: ResolveDiscordOutboundSessionRouteParams,
  channelId: string,
): Promise<string | null> {
  const cacheKey = params.fetchChannel
    ? undefined
    : `${params.accountId ?? "default"}:${channelId}`;
  if (cacheKey && dmRecipientByChannel.has(cacheKey)) {
    return dmRecipientByChannel.get(cacheKey) ?? null;
  }
  let channel: APIChannel | undefined;
  try {
    params.assertDirectAdapterHandoff?.();
    channel = params.fetchChannel
      ? await params.fetchChannel(channelId)
      : await getChannel(
          createDiscordClient({ cfg: params.cfg, accountId: params.accountId ?? undefined }).rest,
          channelId,
        );
  } catch {
    return null;
  }
  if (!channel) {
    return null;
  }
  const recipients = channel.type === ChannelType.DM ? (channel.recipients ?? []) : [];
  const recipientId = recipients.length === 1 ? (recipients[0]?.id ?? null) : null;
  if (cacheKey) {
    if (dmRecipientByChannel.size >= DM_RECIPIENT_CACHE_LIMIT) {
      dmRecipientByChannel.clear();
    }
    dmRecipientByChannel.set(cacheKey, recipientId);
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
  if (!isDm && !explicitThreadId && /^\d+$/.test(parsed.id)) {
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
