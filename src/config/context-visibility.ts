import { resolveChannelAccountEntry } from "../routing/account-lookup.js";
import { normalizeAccountId } from "../routing/session-key.js";
import type { OpenClawConfig } from "./config.js";
import type { ContextVisibilityMode } from "./types.base.js";

type ChannelContextVisibilityConfig = {
  contextVisibility?: ContextVisibilityMode;
  accounts?: Record<string, { contextVisibility?: ContextVisibilityMode }>;
};

export function resolveChannelContextVisibilityMode(params: {
  cfg: OpenClawConfig;
  channel: string;
  accountId?: string | null;
  configuredContextVisibility?: ContextVisibilityMode;
}): ContextVisibilityMode {
  if (params.configuredContextVisibility) {
    return params.configuredContextVisibility;
  }
  const channelConfig = params.cfg.channels?.[params.channel] as
    | ChannelContextVisibilityConfig
    | undefined;
  const accountId = normalizeAccountId(params.accountId);
  const accountMode = resolveChannelAccountEntry(
    channelConfig?.accounts,
    accountId,
    params.channel,
  )?.contextVisibility;
  return (
    accountMode ??
    channelConfig?.contextVisibility ??
    params.cfg.channels?.defaults?.contextVisibility ??
    "all"
  );
}
