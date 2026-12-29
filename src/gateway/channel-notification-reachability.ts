import { getLoadedChannelPlugin } from "../channels/plugins/index.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { channelNotificationAccountKey } from "../infra/notification-channel-preferences.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { UserChannelIdentity } from "../state/user-profiles.types.js";

const log = createSubsystemLogger("gateway/channel-notifications");

export const NO_DIRECT_MESSAGES = "This chat app can't send you direct messages from this account.";

const unreachableAccounts = new Map<string, string>();

export function noteChannelNotificationReachability(
  identity: UserChannelIdentity,
  reason: string | undefined,
): void {
  const key = channelNotificationAccountKey(identity);
  if (reason === undefined) {
    unreachableAccounts.delete(key);
    return;
  }
  if (unreachableAccounts.get(key) === reason) {
    return;
  }
  unreachableAccounts.set(key, reason);
  log.warn("channel notification account unreachable", {
    channel: identity.channelId,
    reason,
    retry: false,
  });
}

export function resolveChannelNotificationDirectTarget(
  cfg: OpenClawConfig,
  identity: UserChannelIdentity,
) {
  const messaging = getLoadedChannelPlugin(identity.channelId)?.messaging;
  return {
    messaging,
    resolution: messaging?.resolveDirectTarget?.({
      cfg,
      accountId: identity.accountId,
      senderId: identity.senderId,
    }),
  };
}

export function readChannelNotificationUnreachableReason(
  cfg: OpenClawConfig,
  identity: UserChannelIdentity,
): string | undefined {
  const { messaging, resolution } = resolveChannelNotificationDirectTarget(cfg, identity);
  if (!messaging) {
    return undefined;
  }
  if (resolution?.kind === "unreachable") {
    return resolution.reason;
  }
  return resolution?.kind === "direct"
    ? unreachableAccounts.get(channelNotificationAccountKey(identity))
    : NO_DIRECT_MESSAGES;
}
