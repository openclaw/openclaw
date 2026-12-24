import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  buildAgentSessionKey,
  resolveChannelDmScope,
  type RoutePeer,
} from "../../routing/resolve-route.js";

export function buildOutboundBaseSessionKey(params: {
  cfg: OpenClawConfig;
  agentId: string;
  channel: string;
  accountId?: string | null;
  peer: RoutePeer;
}): string {
  const { cfg, ...route } = params;
  return buildAgentSessionKey({
    ...route,
    mainKey: cfg.session?.mainKey,
    dmScope: resolveChannelDmScope(cfg, route.channel),
    groupScope: cfg.session?.groupScope ?? "per-group",
    identityLinks: cfg.session?.identityLinks,
  });
}
