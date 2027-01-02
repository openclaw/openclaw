import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeAccountId } from "../routing/account-id.js";
import { isChannelAccountExplicitlyDisabled } from "./account-config-enabled.js";
import { getLoadedChannelPlugin } from "./plugins/index.js";

// Scheduled tools run with the process plugin. A request-scoped registry
// can explain a mismatch, but cannot authorize a later run.
export function getToolPolicyChannelPlugin(channel: string) {
  try {
    return getLoadedChannelPlugin(channel);
  } catch {
    return null;
  }
}

export function scheduledAccountStatus(
  plugin: ReturnType<typeof getToolPolicyChannelPlugin>,
  config: OpenClawConfig,
  accountId: string,
) {
  if (plugin === null) {
    return "lookup failed";
  }
  try {
    const matchesAccount = (id: string) => normalizeAccountId(id) === accountId;
    if (plugin?.config.listAccountIds(config).some(matchesAccount) === true) {
      return "account listed";
    }
    return plugin ? "account not listed" : "plugin not loaded";
  } catch {
    return "account list unreadable";
  }
}

export function isChannelAccountRetired(cfg: OpenClawConfig, channel: string, accountId: string) {
  const hasAccounts = Object.keys(cfg.channels?.[channel]?.accounts ?? {}).length > 0;
  return (
    isChannelAccountExplicitlyDisabled({ cfg, channel, accountId }) ||
    scheduledAccountStatus(
      getToolPolicyChannelPlugin(channel),
      hasAccounts ? { ...cfg, bindings: [] } : cfg,
      accountId,
    ) === "account not listed"
  );
}
