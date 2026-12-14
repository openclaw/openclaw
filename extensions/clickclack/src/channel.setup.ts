import type { ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import { clickClackConfigAdapter, clickClackMeta, clickClackSecurity } from "./channel-config.js";
import { clickClackConfigSchema } from "./config-schema.js";
import { clickClackSetupContract } from "./setup-core.js";
import { clickClackSetupWizard } from "./setup-surface.js";
import type { ResolvedClickClackAccount } from "./types.js";

export const clickClackSetupPlugin: ChannelPlugin<ResolvedClickClackAccount> = {
  id: "clickclack",
  meta: clickClackMeta,
  capabilities: {
    chatTypes: ["direct", "group"],
    threads: true,
    blockStreaming: true,
  },
  reload: { configPrefixes: ["channels.clickclack"] },
  configSchema: clickClackConfigSchema,
  config: clickClackConfigAdapter,
  security: clickClackSecurity,
  setupContract: clickClackSetupContract,
  setupWizard: clickClackSetupWizard,
};
