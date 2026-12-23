import { getLoadedChannelPlugin } from "../channels/plugins/index.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import type { SystemAgentOperation } from "./operation-types.js";

type ChannelBotSettingOperation = Extract<SystemAgentOperation, { kind: "channel-bot-setting" }>;

async function resolveChange(operation: ChannelBotSettingOperation) {
  const adapter = getLoadedChannelPlugin(operation.channel)?.botSettings;
  if (!adapter) {
    throw new Error(
      `${operation.channel} is not active here or has no bot settings that OpenClaw can change. Check openclaw channels status, or run openclaw channels add.`,
    );
  }
  const { accountId, setting, enabled } = operation;
  const cfg = await captureRuntimeConfigAsyncReader()();
  return { adapter, change: { cfg, accountId, setting, enabled } };
}

export async function reviewChannelBotSetting(
  operation: ChannelBotSettingOperation,
): Promise<ChannelBotSettingOperation> {
  const { adapter, change } = await resolveChange(operation);
  const { accountId, botId, description } = await adapter.describe(change);
  return { ...operation, accountId, reviewed: { botId, description } };
}

export async function applyChannelBotSetting(
  operation: ChannelBotSettingOperation,
): Promise<{ summary: string }> {
  if (!operation.reviewed) {
    throw new Error("This bot setting change was not reviewed. Request it again.");
  }
  const { adapter, change } = await resolveChange(operation);
  return await adapter.apply({ ...change, botId: operation.reviewed.botId });
}
