import type { CronScheduledToolPolicy } from "../cron/scheduled-tool-policy.js";
import { DEFAULT_ACCOUNT_ID } from "../routing/account-id.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { normalizeMessageChannel } from "../utils/message-channel-normalize.js";

/** The dashboard has no native account. This stable shape is not a read grant. */
export function isDashboardReadPolicy(policy?: CronScheduledToolPolicy): boolean {
  return (
    policy?.mode === "account" &&
    policy.ownerAccountId === DEFAULT_ACCOUNT_ID &&
    parseAgentSessionKey(policy.ownerSessionKey)?.rest.startsWith("dashboard:") === true
  );
}

/** A single provider read destination, admitted by the scheduler, not supplied by the tool. */
export type ScheduledReadDestination = Readonly<{
  channel: string;
  channelId: string;
  accountId: string;
}>;

export function scheduledDestinationReadAccount(
  destination: ScheduledReadDestination | undefined,
  action: unknown,
  channel: unknown,
  target: unknown,
): string | undefined {
  return destination &&
    action === "read" &&
    typeof channel === "string" &&
    normalizeMessageChannel(channel) === destination.channel &&
    (target === destination.channelId || target === `channel:${destination.channelId}`)
    ? destination.accountId
    : undefined;
}
