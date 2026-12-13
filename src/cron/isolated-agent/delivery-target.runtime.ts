import { resolveChannelDefaultAccountId } from "../../channels/plugins/helpers.js";
import type { ChannelId } from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveOutboundChannelPlugin } from "../../infra/outbound/channel-resolution.js";
import {
  resolveOutboundSessionRoute,
  type OutboundSessionRoute,
} from "../../infra/outbound/outbound-session.js";
import {
  resolveChannelTarget,
  type ResolvedMessagingTarget,
} from "../../infra/outbound/target-resolver.js";
import { DEFAULT_ACCOUNT_ID } from "../../routing/account-id.js";
export { getLoadedChannelPluginForRead } from "../../channels/plugins/registry-loaded.js";
export { mapAllowFromEntries } from "../../plugin-sdk/channel-config-helpers.js";
export { resolveFirstBoundAccountId } from "../../routing/bound-account-read.js";
export { resolveProactiveDeliveryTargetWithSessionRoute } from "../../infra/outbound/targets.js";

export function resolveChannelDefaultAccountIdForDelivery(params: {
  cfg: OpenClawConfig;
  channel: ChannelId;
  agentId: string;
}): string | undefined {
  const plugin = resolveOutboundChannelPlugin({ ...params, allowBootstrap: true });
  const accountId = plugin
    ? resolveChannelDefaultAccountId({ plugin, cfg: params.cfg })
    : undefined;
  return accountId === DEFAULT_ACCOUNT_ID ? undefined : accountId;
}

export async function resolveChannelTargetForDelivery(params: {
  cfg: OpenClawConfig;
  channel: ChannelId;
  agentId: string;
  input: string;
  accountId?: string | null;
}): Promise<{ ok: true; target: ResolvedMessagingTarget } | { ok: false; error: Error }> {
  const plugin = resolveOutboundChannelPlugin({
    channel: params.channel,
    cfg: params.cfg,
    agentId: params.agentId,
    allowBootstrap: true,
  });
  try {
    return await resolveChannelTarget({
      cfg: params.cfg,
      channel: params.channel,
      input: params.input,
      accountId: params.accountId,
      unknownTargetMode: "normalized",
      plugin,
    });
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err : new Error(String(err)),
    };
  }
}

export async function resolveOutboundSessionRouteForDelivery(params: {
  cfg: OpenClawConfig;
  channel: ChannelId;
  agentId: string;
  accountId?: string | null;
  target: string;
  resolvedTarget?: ResolvedMessagingTarget;
  threadId?: string | number | null;
  currentSessionKey?: string;
}): Promise<OutboundSessionRoute | null> {
  const plugin = resolveOutboundChannelPlugin({
    channel: params.channel,
    cfg: params.cfg,
    agentId: params.agentId,
    allowBootstrap: true,
  });
  return await resolveOutboundSessionRoute({ ...params, plugin });
}

export function channelCanResolveOutboundSessionRoute(params: {
  cfg: OpenClawConfig;
  channel: ChannelId;
  agentId: string;
}): boolean {
  return Boolean(
    resolveOutboundChannelPlugin({
      channel: params.channel,
      cfg: params.cfg,
      agentId: params.agentId,
      allowBootstrap: true,
    })?.messaging?.resolveOutboundSessionRoute,
  );
}
