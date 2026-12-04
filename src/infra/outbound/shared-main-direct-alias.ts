import { isRouteBinding, listConfiguredBindings } from "../../config/bindings.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { normalizeRouteBindingChannelId } from "../../routing/binding-scope.js";
import { buildAgentMainSessionKey } from "../../routing/session-key.js";
import type { OutboundSessionRoute } from "./outbound-session.js";

/** A direct alias identifies Home only when no account on the channel can isolate DMs. */
export function isSharedMainDirectAlias(params: {
  cfg: OpenClawConfig;
  agentId: string;
  channel: string;
  route: OutboundSessionRoute;
}): boolean {
  const { cfg, agentId, route } = params;
  if (
    route.recipientSessionExact !== "direct-alias" ||
    route.chatType !== "direct" ||
    route.sessionKey !== route.baseSessionKey ||
    route.sessionKey !== buildAgentMainSessionKey({ agentId, mainKey: cfg.session?.mainKey }) ||
    (cfg.session?.dmScope ?? "main") !== "main"
  ) {
    return false;
  }
  const channel = normalizeRouteBindingChannelId(params.channel);
  return !listConfiguredBindings(cfg).some(
    (binding) =>
      isRouteBinding(binding) &&
      binding.session?.dmScope !== undefined &&
      binding.session.dmScope !== "main" &&
      normalizeRouteBindingChannelId(binding.match.channel) === channel,
  );
}
