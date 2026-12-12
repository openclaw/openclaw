import {
  channelMediaLimitReloadPrefixes,
  describeAccountSnapshot,
} from "openclaw/plugin-sdk/account-helpers";
import type { ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import {
  msteamsConfigAdapter,
  msteamsMeta,
  type ResolvedMSTeamsAccount,
} from "./channel-config.js";
import { MSTeamsChannelConfigSchema } from "./config-schema.js";
import { msteamsSetupContract } from "./setup-core.js";
import { msteamsSetupWizard } from "./setup-surface.js";

export const msteamsSetupPlugin: ChannelPlugin<ResolvedMSTeamsAccount> = {
  id: "msteams",
  meta: msteamsMeta,
  capabilities: {
    chatTypes: ["direct", "channel", "group", "thread"],
    polls: true,
    threads: true,
    media: true,
    // Retain bounded in-memory transfers; file-consent and Graph use separate upload APIs.
    mediaMaxMb: { inbound: 8, outbound: 100 },
    reactions: true,
  },
  reload: {
    configPrefixes: ["channels.msteams"],
    noopPrefixes: ["messages.inbound", ...channelMediaLimitReloadPrefixes("msteams")],
  },
  configSchema: MSTeamsChannelConfigSchema,
  config: {
    ...msteamsConfigAdapter,
    isConfigured: (account) => account.configured,
    describeAccount: (account) =>
      describeAccountSnapshot({
        account,
        configured: account.configured,
        extra: { tokenStatus: account.tokenStatus },
      }),
  },
  setupWizard: msteamsSetupWizard,
  setupContract: msteamsSetupContract,
};
