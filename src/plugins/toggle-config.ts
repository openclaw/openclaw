import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeChatChannelId } from "../channels/ids.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginEntryConfig } from "../config/types.plugins.js";
import { mergeDeep } from "../infra/deep-merge.js";
import { normalizePluginConfigList } from "./config-normalization-shared.js";
import { normalizePluginId } from "./config-state.js";
import { packEntryConfigKeys, type PackEntryWriteTarget } from "./pack-entry-alias.js";

/** Returns config with a plugin enabled/disabled and optional built-in channel state synced. */
export function setPluginEnabledInConfig(
  config: OpenClawConfig,
  pluginId: string,
  enabled: boolean,
  options: { updateChannelConfig?: boolean; packEntry?: PackEntryWriteTarget } = {},
): OpenClawConfig {
  if (options.packEntry) {
    const entries = { ...config.plugins?.entries };
    for (const key of packEntryConfigKeys(entries, options.packEntry)) {
      entries[key] = { ...entries[key], enabled };
    }
    return { ...config, plugins: { ...config.plugins, entries } };
  }
  const builtInChannelId = normalizeChatChannelId(pluginId);
  const resolvedId = normalizePluginId(builtInChannelId ?? pluginId);
  const rawEntries = Object.entries(config.plugins?.entries ?? {});
  let existingEntry: PluginEntryConfig = {};
  // Fold aliases first and the canonical entry last so duplicate config keeps
  // every nested setting while canonical values win independent of file order.
  const existingEntries = rawEntries
    .filter(([entryId]) => normalizePluginId(entryId) === resolvedId)
    .toSorted(([leftId], [rightId]) => {
      if (leftId === resolvedId) {
        return rightId === resolvedId ? 0 : 1;
      }
      if (rightId === resolvedId) {
        return -1;
      }
      return leftId.localeCompare(rightId, "en");
    });
  for (const [, entry] of existingEntries) {
    existingEntry = mergeDeep(existingEntry, entry) as PluginEntryConfig;
  }

  const next: OpenClawConfig = {
    ...config,
    plugins: {
      ...config.plugins,
      ...(Array.isArray(config.plugins?.allow)
        ? { allow: normalizePluginConfigList(config.plugins.allow, normalizePluginId) }
        : {}),
      ...(Array.isArray(config.plugins?.deny)
        ? { deny: normalizePluginConfigList(config.plugins.deny, normalizePluginId) }
        : {}),
      entries: {
        ...Object.fromEntries(
          rawEntries.filter(([entryId]) => normalizePluginId(entryId) !== resolvedId),
        ),
        [resolvedId]: {
          ...existingEntry,
          enabled,
        },
      },
    },
  };

  if (!builtInChannelId || options.updateChannelConfig === false) {
    return next;
  }

  const channels = config.channels as Record<string, unknown> | undefined;
  return {
    ...next,
    channels: {
      ...config.channels,
      [builtInChannelId]: {
        ...asNonArrayRecord(channels?.[builtInChannelId]),
        enabled,
      },
    },
  };
}
