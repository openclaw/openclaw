import type { ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import { getChatChannelMeta } from "openclaw/plugin-sdk/channel-plugin-common";
import {
  DEFAULT_ACCOUNT_ID,
  inspectClickClackAccount,
  listClickClackAccountIds,
  resolveClickClackAccount,
  resolveClickClackAccountAsync,
  resolveClickClackAccountConfig,
  resolveClickClackAllowFrom,
  resolveDefaultClickClackAccountId,
} from "./accounts.js";
import { clickClackIngressIdentity } from "./ingress-identity.js";
import type { CoreConfig, ResolvedClickClackAccount } from "./types.js";

export const CLICKCLACK_CHANNEL_ID = "clickclack" as const;
export const clickClackMeta = { ...getChatChannelMeta(CLICKCLACK_CHANNEL_ID) };

export const clickClackConfigAdapter = {
  listAccountIds: (cfg) => listClickClackAccountIds(cfg as CoreConfig),
  resolveAccount: (cfg, accountId) =>
    resolveClickClackAccount({ cfg: cfg as CoreConfig, accountId }),
  resolveAccountAsync: (cfg, accountId) =>
    // SAFETY: The registered channel schema validates ClickClack account configuration.
    resolveClickClackAccountAsync({ cfg: cfg as CoreConfig, accountId }),
  // SAFETY: The registered channel schema validates ClickClack account configuration.
  inspectAccount: (cfg, accountId) => inspectClickClackAccount(cfg as CoreConfig, accountId),
  defaultAccountId: (cfg) => resolveDefaultClickClackAccountId(cfg as CoreConfig),
  isConfigured: (account) => account.configured,
  resolveAllowFrom: ({ cfg, accountId }) =>
    resolveClickClackAllowFrom(resolveClickClackAccountConfig(cfg as CoreConfig, accountId)),
  resolveDefaultTo: ({ cfg, accountId }) =>
    resolveClickClackAccountConfig(cfg as CoreConfig, accountId).defaultTo?.trim() ||
    "channel:general",
} satisfies ChannelPlugin<ResolvedClickClackAccount>["config"];

export const clickClackSecurity = {
  resolveOpenGroupAccess: ({ cfg, accountId }) => {
    const allowFrom = clickClackConfigAdapter.resolveAllowFrom({ cfg, accountId });
    return allowFrom.some(clickClackIngressIdentity.isWildcardEntry)
      ? {
          detail: "Any human sender in the workspace can satisfy the group sender allowlist.",
          remediation:
            "Set allowFrom to trusted ClickClack user IDs and require mentions where appropriate.",
        }
      : null;
  },
} satisfies NonNullable<ChannelPlugin<ResolvedClickClackAccount>["security"]>;

export { DEFAULT_ACCOUNT_ID };
