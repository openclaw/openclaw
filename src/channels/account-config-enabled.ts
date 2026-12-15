import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveChannelAccountEntry } from "../routing/account-lookup.js";

export function assertChannelEnabled(cfg: OpenClawConfig, channel: string): void {
  if (asOptionalRecord(cfg.channels?.[channel])?.enabled === false) {
    throw new Error(`Channel ${channel} is disabled.`);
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
