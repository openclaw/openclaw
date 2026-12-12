import { channelMediaLimitReloadPrefixes } from "openclaw/plugin-sdk/account-helpers";
import type { ChannelPlugin } from "openclaw/plugin-sdk/core";
import {
  describeMattermostAccount,
  mattermostConfigAdapter,
  mattermostMeta,
  resolveMattermostGatewayAuthBypassPaths,
} from "./channel-config-shared.js";
import { MattermostChannelConfigSchema } from "./config-surface.js";
import { isMattermostConfigured, type ResolvedMattermostAccount } from "./mattermost/accounts.js";
import { mattermostSetupContract } from "./setup-core.js";
import { mattermostSetupWizard } from "./setup-surface.js";

export const mattermostSetupPlugin: ChannelPlugin<ResolvedMattermostAccount> = {
  id: "mattermost",
  meta: mattermostMeta,
  capabilities: {
    chatTypes: ["direct", "channel", "group", "thread"],
    reactions: true,
    threads: true,
    media: true,
    mediaMaxMb: { inbound: 100, outbound: 100 },
    nativeCommands: true,
  },
  reload: {
    configPrefixes: ["channels.mattermost"],
    noopPrefixes: ["messages.inbound", ...channelMediaLimitReloadPrefixes("mattermost")],
    /**
     * accounts.default is promoted; named resolution merges only channel-wide fields
     * plus the selected account. Runtime monitor, debounce, and ingress use accountId.
     */
    accountScopedRestart: true,
  },
  configSchema: MattermostChannelConfigSchema,
  config: {
    ...mattermostConfigAdapter,
    isConfigured: isMattermostConfigured,
    describeAccount: describeMattermostAccount,
  },
  gateway: {
    resolveGatewayAuthBypassPaths: resolveMattermostGatewayAuthBypassPaths,
  },
  setupContract: mattermostSetupContract,
  setupWizard: mattermostSetupWizard,
};
