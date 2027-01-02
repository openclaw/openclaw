import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { assertChannelEnabled } from "../../channels/account-config-enabled.js";
import { resolveChannelAccount } from "../../channels/account-resolution.js";
import type { AnyChannelPlugin as ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import type { ChannelMessageActionName } from "../../channels/plugins/types.public.js";
import { formatRecoveryCommand } from "../../cli/command-format.js";
import { formatUnknownChannelMessage } from "../../cli/error-format.js";
import { getSelectedCliProfile } from "../../cli/profile.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  type OfficialExternalPluginRepairHint,
  resolveMissingOfficialExternalChannelPluginRepairHint,
  resolveMissingOfficialExternalChannelPluginRepairHints,
} from "../../plugins/official-external-plugin-repair-hints.js";
import type { PluginRegistry } from "../../plugins/registry-types.js";
import { defaultRuntime } from "../../runtime.js";
import { isAccountEnabled } from "../../shared/account-enabled.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel-constants.js";
import {
  isDeliverableMessageChannel,
  normalizeMessageChannel,
} from "../../utils/message-channel.js";
import { createDedupeCache } from "../dedupe.js";
import { formatErrorMessage } from "../errors.js";
import { resolveOutboundChannelPlugin } from "./channel-resolution.js";
import {
  findChannelPluginInRegistry,
  getRuntimeVisibleChannelPlugin,
  listRuntimeVisibleChannelPlugins,
} from "./runtime-visible-channels.js";

export function isConfiguredChannel(cfg: OpenClawConfig, channelId: string): boolean {
  const entry = asOptionalRecord(asOptionalRecord(cfg.channels)?.[channelId]);
  return entry !== undefined && entry.enabled !== false;
}

function listConfiguredOfficialExternalRepairHints(
  cfg: OpenClawConfig,
): OfficialExternalPluginRepairHint[] {
  const channels = asOptionalRecord(cfg.channels);
  if (!channels) {
    return [];
  }
  return resolveMissingOfficialExternalChannelPluginRepairHints({
    config: cfg,
    channelIds: Object.keys(channels).filter((channelId) => isConfiguredChannel(cfg, channelId)),
  });
}

function formatMissingOfficialExternalChannelsMessage(
  hints: readonly OfficialExternalPluginRepairHint[],
): string {
  const [onlyHint] = hints;
  if (hints.length === 1 && onlyHint) {
    return `Configured official external channel ${onlyHint.label} is missing its plugin. ${onlyHint.repairHint}`;
  }
  const labels = hints.map((hint) => hint.label).join(", ");
  const installCommands = hints.map((hint) => hint.installCommand).join("; ");
  return `Configured official external channels ${labels} are missing their plugins. Run: openclaw doctor --fix, or install individually: ${installCommands}.`;
}

const loggedChannelSelectionErrors = createDedupeCache({
  ttlMs: 0,
  maxSize: 1024,
});

function logChannelSelectionError(
  pluginId: string,
  accountId: string,
  operation: "inspectAccount" | "resolveAccount" | "isConfigured",
  error: unknown,
) {
  const message = formatErrorMessage(error);
  const key = `${pluginId}:${accountId}:${operation}:${message}`;
  if (loggedChannelSelectionErrors.check(key)) {
    return;
  }
  defaultRuntime.error?.(
    `[channel-selection] ${pluginId}(${accountId}) ${operation} failed: ${message}`,
  );
}

type AccountResolutionMode = "strict" | "read_only";

export async function hasConfiguredMessageAccount(
  plugin: ChannelPlugin,
  cfg: OpenClawConfig,
  accountResolution: AccountResolutionMode,
): Promise<boolean> {
  const accountIds = plugin.config.listAccountIds(cfg);
  for (const accountId of accountIds) {
    let operation: "inspectAccount" | "resolveAccount" = "inspectAccount";
    let account: unknown;
    try {
      if (accountResolution === "read_only") {
        const inspection = asOptionalRecord(await plugin.config.inspectAccount?.(cfg, accountId));
        if (inspection) {
          if (isAccountEnabled(inspection) && inspection.configured === true) {
            return true;
          }
          continue;
        }
      }
      operation = "resolveAccount";
      account = await resolveChannelAccount({ plugin, cfg, accountId });
    } catch (error) {
      logChannelSelectionError(plugin.id, accountId, operation, error);
      continue;
    }
    const enabled = plugin.config.isEnabled
      ? plugin.config.isEnabled(account, cfg)
      : isAccountEnabled(account);
    if (!enabled) {
      continue;
    }
    try {
      if ((await plugin.config.isConfigured?.(account, cfg)) ?? true) {
        return true;
      }
    } catch (error) {
      logChannelSelectionError(plugin.id, accountId, "isConfigured", error);
    }
  }

  return false;
}

async function listConfiguredMessageChannelPlugins(
  cfg: OpenClawConfig,
  accountResolution: AccountResolutionMode = "strict",
  action?: ChannelMessageActionName,
): Promise<ChannelPlugin[]> {
  const plugins: ChannelPlugin[] = [];
  for (const plugin of listRuntimeVisibleChannelPlugins()) {
    if (
      isAccountEnabled(cfg.channels?.[plugin.id]) &&
      resolveOutboundChannelPlugin({ channel: plugin.id, cfg, action }) &&
      (await hasConfiguredMessageAccount(plugin, cfg, accountResolution))
    ) {
      plugins.push(plugin);
    }
  }
  return plugins;
}

export async function listConfiguredMessageChannels(cfg: OpenClawConfig): Promise<string[]> {
  return (await listConfiguredMessageChannelPlugins(cfg)).map((plugin) => plugin.id);
}

export class NoConfiguredMessageChannelError extends Error {}

export function resolveMessageChannelPlugin(params: {
  cfg: OpenClawConfig;
  channel: string;
  agentId?: string;
  allowBootstrap?: false;
  action?: ChannelMessageActionName;
}) {
  const { channel, cfg, agentId } = params;
  let actionDeclined = false;
  let registry: PluginRegistry | undefined;
  const selectedPlugin = resolveOutboundChannelPlugin({
    channel,
    cfg,
    agentId,
    allowBootstrap: params.allowBootstrap ?? true,
    action: params.action,
    onActionBootstrap: (selected) => {
      registry = selected;
    },
    onActionDeclined: () => {
      actionDeclined = true;
    },
  });
  if (selectedPlugin) {
    return {
      channel: selectedPlugin.id,
      plugin: selectedPlugin,
      ...(registry && findChannelPluginInRegistry(registry, selectedPlugin.id) === selectedPlugin
        ? { pluginRegistry: registry }
        : {}),
    };
  }
  if (
    params.action &&
    (actionDeclined || getRuntimeVisibleChannelPlugin(channel)?.actions?.handleAction)
  ) {
    throw new Error(`Message action ${params.action} not supported for channel ${channel}.`);
  }
  return undefined;
}

export async function resolveMessageChannelSelection(params: {
  cfg: OpenClawConfig;
  channel?: string | null;
  fallbackChannel?: string | null;
  agentId?: string;
  allowBootstrap?: false;
  action?: ChannelMessageActionName;
  accountResolution?: AccountResolutionMode;
}): Promise<{
  channel: string;
  plugin: ChannelPlugin;
  pluginRegistry?: PluginRegistry;
  channelInferred?: true;
}> {
  const normalized = normalizeMessageChannel(params.channel);
  for (const field of ["channel", "fallbackChannel"] as const) {
    const cfg = params.cfg;
    const channel = field === "channel" ? normalized : normalizeMessageChannel(params[field]);
    if (!channel) {
      continue;
    }
    assertChannelEnabled(cfg, channel);
    const selection = resolveMessageChannelPlugin({ ...params, channel });
    if (selection) {
      return selection;
    }
  }

  if (normalized) {
    if (!isDeliverableMessageChannel(normalized) && !getRuntimeVisibleChannelPlugin(normalized)) {
      if (normalized === INTERNAL_MESSAGE_CHANNEL) {
        throw new Error(
          "WebChat replies stay in the current conversation. WebChat cannot be selected as an outbound channel.",
        );
      }
      throw new Error(formatUnknownChannelMessage({ channel: normalized }));
    }
    const repairHint = isConfiguredChannel(params.cfg, normalized)
      ? resolveMissingOfficialExternalChannelPluginRepairHint({
          config: params.cfg,
          channelId: normalized,
        })
      : null;
    if (repairHint?.channelId === normalized) {
      throw new Error(`Channel is unavailable: ${normalized}. ${repairHint.repairHint}`);
    }
    throw new Error(`Channel is unavailable: ${normalized}`);
  }

  const configuredPlugins = await listConfiguredMessageChannelPlugins(
    params.cfg,
    params.accountResolution,
    params.action,
  );
  const configured = configuredPlugins.map((plugin) => plugin.id);
  const [plugin] = configuredPlugins;
  if (configuredPlugins.length === 1 && plugin) {
    return {
      channel: plugin.id,
      plugin,
      channelInferred: true,
    };
  }
  if (configured.length === 0) {
    const repairHints = listConfiguredOfficialExternalRepairHints(params.cfg);
    if (repairHints.length > 0) {
      throw new Error(
        `Channel is required (no available channels detected). ${formatMissingOfficialExternalChannelsMessage(repairHints)}`,
      );
    }
    const env = {
      OPENCLAW_PROFILE: getSelectedCliProfile(),
      OPENCLAW_CONTAINER_HINT: process.env.OPENCLAW_CONTAINER_HINT,
    };
    const add = formatRecoveryCommand("openclaw channels add", env);
    const list = formatRecoveryCommand("openclaw channels list --all", env);
    throw new NoConfiguredMessageChannelError(
      "Channel is required (no configured channels detected). " +
        `Run ${add} to configure one, or pass --channel <channel> after enabling a channel. ` +
        `Use ${list} to see available channel ids.`,
    );
  }
  throw new Error(
    `Channel is required when multiple channels are configured: ${configured.join(", ")}. Pass --channel <channel> to choose one.`,
  );
}
