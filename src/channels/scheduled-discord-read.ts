import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import type { ScheduledToolPolicyContext } from "../agents/scheduled-tool-policy.js";
import { DEFAULT_ACCOUNT_ID } from "../routing/account-id.js";
import { parseAgentSessionKey } from "../routing/session-key.js";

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
    normalizeOptionalLowercaseString(channel) !== "discord"
  ) {
    return undefined;
  }
  const target = normalizeOptionalString(params.channelId) ?? normalizeOptionalString(params.to);
  return target ? grant.discordReadAccountFor(target) : undefined;
}
