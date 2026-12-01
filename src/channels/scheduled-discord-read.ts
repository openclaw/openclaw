import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { ScheduledToolPolicyContext } from "../agents/scheduled-tool-policy.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveOutboundChannelPlugin } from "../infra/outbound/channel-resolution.js";
import { resolveMessageAgentBinding } from "../infra/outbound/message-agent-binding.js";
import { DEFAULT_ACCOUNT_ID, normalizeOptionalAccountId } from "../routing/account-id.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { normalizeMessageChannel } from "../utils/message-channel-normalize.js";
import { resolveChannelDefaultAccountId } from "./plugins/helpers.js";

export type DiscordReadAccountFor = (target: string) => string | undefined;

/** A Control UI turn has no native bot account. Do not reinterpret a real Discord creator's default. */
export function isDashboardDiscordRead(
  policy?: ScheduledToolPolicyContext,
  restoredDashboard = false,
): boolean {
  if (policy?.mode !== "account" || policy.ownerAccountId !== DEFAULT_ACCOUNT_ID) {
    return false;
  }
  const origin = policy.ownerOrigin;
  return (
    origin?.kind === "control-ui" ||
    (origin?.kind === "local" &&
      parseAgentSessionKey(policy.ownerSessionKey)?.rest.startsWith("dashboard:") === true) ||
    (restoredDashboard &&
      (origin === undefined ||
        origin.kind === "unknown" ||
        (origin.kind === "external" && origin.channel === "webchat")))
  );
}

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

/** Use Discord's history target precedence. All other actions retain their original account policy. */
export function scheduledDiscordReadAccount(
  grant: { discordReadAccountFor?: DiscordReadAccountFor } | undefined,
  action: unknown,
  channel: unknown,
  params: Record<string, unknown>,
): string | undefined {
  if (
    !grant?.discordReadAccountFor ||
    action !== "read" ||
    typeof channel !== "string" ||
    normalizeMessageChannel(channel) !== "discord"
  ) {
    return undefined;
  }
  const target =
    normalizeOptionalString(params.channelId) ??
    normalizeOptionalString(params.to) ??
    normalizeOptionalString(params.target) ??
    normalizeOptionalString(params.threadId);
  return target ? grant.discordReadAccountFor(target) : undefined;
}
