import { getLoadedChannelPlugin } from "../channels/plugins/index.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import type { SystemAgentOperation } from "./operation-types.js";
import type { SystemAgentCommandDeps } from "./operations-parse.js";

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

function assertAccountNotStopped(
  channel: string,
  accountId: string,
  deps: SystemAgentCommandDeps | undefined,
) {
  if (deps?.isChannelAccountStopped?.(channel, accountId)) {
    throw new Error(
      `The ${channel} account "${accountId}" is stopped. Start it again, then ask again.`,
    );
  }
}

export async function reviewChannelBotSetting(
  operation: ChannelBotSettingOperation,
  deps?: SystemAgentCommandDeps,
): Promise<ChannelBotSettingOperation> {
  const { adapter, change } = await resolveChange(operation);
  const { accountId, botId, description } = await adapter.describe(change);
  assertAccountNotStopped(operation.channel, accountId, deps);
  return { ...operation, accountId, reviewed: { botId, description } };
}

export async function applyChannelBotSetting(
  operation: ChannelBotSettingOperation,
  options: { deps?: SystemAgentCommandDeps; assertCurrent?: () => void },
): Promise<{ summary: string }> {
  const { accountId, channel, reviewed } = operation;
  if (!reviewed || !accountId) {
    throw new Error("This bot setting change was not reviewed. Request it again.");
  }
  const { adapter, change } = await resolveChange(operation);
  return await adapter.apply({
    ...change,
    botId: reviewed.botId,
    assertCurrent: () => {
      options.assertCurrent?.();
      assertAccountNotStopped(channel, accountId, options.deps);
    },
  });
}
