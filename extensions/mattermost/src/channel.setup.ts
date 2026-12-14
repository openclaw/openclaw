import type { ChannelPlugin } from "openclaw/plugin-sdk/core";
import {
  describeMattermostAccount,
  mattermostConfigAdapter,
  mattermostMeta,
  resolveMattermostGatewayAuthBypassPaths,
} from "./channel-config-shared.js";
import { MattermostChannelConfigSchema } from "./config-surface.js";
import { mattermostIngressReceiptTimeSource } from "./ingress-receipt.js";
import { isMattermostConfigured, type ResolvedMattermostAccount } from "./mattermost/accounts.js";
import { mattermostSetupContract } from "./setup-core.js";
import { mattermostSetupWizard } from "./setup-surface.js";

export const mattermostSetupPlugin: ChannelPlugin<ResolvedMattermostAccount> = {
  id: "mattermost",
  ingressReceiptTimeSource: mattermostIngressReceiptTimeSource,
  meta: mattermostMeta,
  capabilities: {
    chatTypes: ["direct", "channel", "group", "thread"],
    reactions: true,
    threads: true,
    media: true,
    nativeCommands: true,
  },
  reload: {
    configPrefixes: ["channels.mattermost"],
    noopPrefixes: ["messages.inbound"],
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
