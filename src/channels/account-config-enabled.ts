import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveChannelAccountEntry } from "../routing/account-lookup.js";
import { DEFAULT_ACCOUNT_ID, normalizeAccountId } from "../routing/session-key.js";
import { isAccountEnabled } from "../shared/account-enabled.js";

export function channelDisabledReason(cfg: OpenClawConfig, channel: string): string | undefined {
  return isAccountEnabled(cfg.channels?.[channel])
    ? undefined
    : `Channel ${channel} is disabled. Choose an enabled channel or ask the operator to enable this one.`;
}

export function assertChannelEnabled(cfg: OpenClawConfig, channel: string): void {
  const reason = channelDisabledReason(cfg, channel);
  if (reason) {
    throw new Error(reason);
  }
}

export function isChannelAccountExplicitlyDisabled(params: {
  cfg: OpenClawConfig;
  channel: string;
  accountId: string;
}): boolean {
  const channel = asOptionalRecord(params.cfg.channels?.[params.channel]);
  const account = asOptionalRecord(
    resolveChannelAccountEntry(
      asOptionalRecord(channel?.accounts),
      params.accountId,
      params.channel,
    ),
  );
  return channel?.enabled === false || account?.enabled === false;
}

export function isChannelAccountExplicitlyEnabled(params: {
  cfg: OpenClawConfig;
  channel: string;
  accountId: string;
}): boolean {
  const channel = asOptionalRecord(params.cfg.channels?.[params.channel]);
  const accounts = asOptionalRecord(channel?.accounts) ?? {};
  const account = asOptionalRecord(
    resolveChannelAccountEntry(accounts, params.accountId, params.channel),
  );
  const listed =
    Object.keys(accounts).length > 0
      ? account !== undefined
      : normalizeAccountId(params.accountId) === DEFAULT_ACCOUNT_ID;
  return (
    listed &&
    channel?.enabled !== false &&
    account?.enabled !== false &&
    (channel?.enabled === true || account?.enabled === true)
  );
}
