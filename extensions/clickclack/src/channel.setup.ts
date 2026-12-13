import type { ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import {
  clickClackConfigAdapter,
  clickClackMediaMaxMb,
  clickClackMeta,
  clickClackReload,
} from "./channel-config.js";
import { clickClackConfigSchema } from "./config-schema.js";
import { clickClackSetupContract } from "./setup-core.js";
import { clickClackSetupWizard } from "./setup-surface.js";
import type { ResolvedClickClackAccount } from "./types.js";

export const clickClackSetupPlugin: ChannelPlugin<ResolvedClickClackAccount> = {
  id: "clickclack",
  meta: clickClackMeta,
  capabilities: {
    chatTypes: ["direct", "group"],
    mediaMaxMb: clickClackMediaMaxMb,
    threads: true,
    blockStreaming: true,
  },
  reload: clickClackReload,
  configSchema: clickClackConfigSchema,
  config: clickClackConfigAdapter,
  setupContract: clickClackSetupContract,
  setupWizard: clickClackSetupWizard,
};
