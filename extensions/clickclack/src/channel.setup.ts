import { channelMediaLimitReloadPrefixes } from "openclaw/plugin-sdk/account-helpers";
import type { ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import { clickClackConfigAdapter, clickClackMeta } from "./channel-config.js";
import { clickClackConfigSchema } from "./config-schema.js";
import { clickClackSetupContract } from "./setup-core.js";
import { clickClackSetupWizard } from "./setup-surface.js";
import type { ResolvedClickClackAccount } from "./types.js";

export const clickClackSetupPlugin: ChannelPlugin<ResolvedClickClackAccount> = {
  id: "clickclack",
  meta: clickClackMeta,
  capabilities: {
    chatTypes: ["direct", "group"],
    mediaMaxMb: { inbound: 64, outbound: 64 },
    threads: true,
    blockStreaming: true,
  },
  reload: {
    configPrefixes: ["channels.clickclack"],
    noopPrefixes: channelMediaLimitReloadPrefixes("clickclack"),
  },
  configSchema: clickClackConfigSchema,
  config: clickClackConfigAdapter,
  setupContract: clickClackSetupContract,
  setupWizard: clickClackSetupWizard,
};
