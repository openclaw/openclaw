import { getChannelPlugin } from "../channels/plugins/index.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { SystemAgentOperation } from "./operation-types.js";

type ChannelBotSettingOperation = Extract<SystemAgentOperation, { kind: "channel-bot-setting" }>;

export function resolveChannelBotSetting(
  operation: ChannelBotSettingOperation,
  cfg: OpenClawConfig,
) {
  const adapter = getChannelPlugin(operation.channel)?.botSettings;
  if (!adapter) {
    throw new Error(`${operation.channel} has no bot settings that OpenClaw can change.`);
  }
  const change = {
    cfg,
    accountId: operation.accountId,
    setting: operation.setting,
    enabled: operation.enabled,
  };
  return {
    describe: () => adapter.describe(change),
    apply: () => adapter.apply(change),
  };
}
