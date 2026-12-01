import type { ScheduledToolPolicyContext } from "../agents/scheduled-tool-policy.js";
import { resolveChannelDefaultAccountId } from "../channels/plugins/helpers.js";
import {
  isDashboardDiscordRead,
  type DiscordReadAccountFor,
} from "../channels/scheduled-discord-read.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveOutboundChannelPlugin } from "../infra/outbound/channel-resolution.js";
import { resolveMessageAgentBinding } from "../infra/outbound/message-agent-binding.js";
import { normalizeOptionalAccountId } from "../routing/account-id.js";

/** Capture the run's selected agent and config, not an account chosen by a prompt or by an announcement. */
export function bindDashboardDiscordRead(
  cfg: OpenClawConfig,
  agentId: string,
  policy: ScheduledToolPolicyContext,
  restoredDashboard = false,
): DiscordReadAccountFor | undefined {
  if (!isDashboardDiscordRead(policy, restoredDashboard)) {
    return undefined;
  }
  return (target) => {
    const plugin = resolveOutboundChannelPlugin({
      cfg,
      agentId,
      channel: "discord",
      allowBootstrap: true,
    });
    if (!plugin) {
      return undefined;
    }
    return normalizeOptionalAccountId(
      resolveMessageAgentBinding(cfg, agentId, "discord", plugin, target) ??
        resolveChannelDefaultAccountId({ cfg, plugin }),
    );
  };
}
