import { z } from "zod";
import { isChannelConfigMetadataKey } from "../../../channels/config-metadata.js";
import { getBootstrapChannelPlugin } from "../../../channels/plugins/bootstrap-registry.js";
import { loadBundledChannelDoctorContractApi } from "../../../channels/plugins/doctor-contract-api.js";
import type { OpenClawConfig } from "../../../config/types.js";
import { createSubsystemLogger } from "../../../logging/subsystem.js";
import { warnUninspectedPluginDiagnostics } from "../../../plugins/discovery-availability.js";
import { discoverConfiguredPluginLoadPaths } from "../../../plugins/discovery.js";
import { applyPluginDoctorCompatibilitySequence } from "../../../plugins/doctor-compatibility-migration.js";
import type { PluginDoctorCompatibilityNormalizer } from "../../../plugins/doctor-contract-module.js";
import {
  type PluginDoctorConfigContracts,
  isPluginDoctorMigrationDeferred,
} from "../../../plugins/doctor-contract-registry.js";
import { listDoctorConfiguredChannelIds } from "./configured-channel-ids.js";
import { isRecord, visitChannelEntries } from "./legacy-config-record-shared.js";

const log = createSubsystemLogger("plugins/doctor-contracts");

export const LegacyHeartbeatVisibilitySchema = z
  .object({
    showOk: z.boolean().optional(),
    showAlerts: z.boolean().optional(),
    useIndicator: z.boolean().optional(),
  })
  .strict()
  .optional();

export function selectLegacyHeartbeatVisibility(
  channel: string,
  entry: Record<string, unknown> | undefined,
) {
  if (!entry) {
    return undefined;
  }
  const keys =
    channel === "feishu"
      ? (["heartbeatVisibility", "heartbeat"] as const)
      : (["heartbeatVisibility"] as const);
  for (const key of keys) {
    const value = entry[key];
    if (value === undefined) {
      continue;
    }
    if (
      channel === "feishu" &&
      (!isRecord(value) ||
        !["showOk", "showAlerts", "useIndicator"].some((field) => Object.hasOwn(value, field)))
    ) {
      continue;
    }
    return { key, value };
  }
  return undefined;
}

export function migrateHeartbeatVisibility(raw: Record<string, unknown>, changes: string[]): void {
  const channels = isRecord(raw.channels) ? raw.channels : null;
  if (!channels) {
    return;
  }
  const migrateEntry = (
    entry: Record<string, unknown>,
    path: string,
    preserveEmptyPluginBlock = false,
  ) => {
    const heartbeat = isRecord(entry.heartbeat) ? entry.heartbeat : null;
    const keys = heartbeat ? Object.keys(heartbeat) : [];
    if (
      !heartbeat ||
      (preserveEmptyPluginBlock && keys.length === 0) ||
      keys.some((key) => key !== "showOk" && key !== "showAlerts" && key !== "useIndicator")
    ) {
      return;
    }
    if (
      preserveEmptyPluginBlock &&
      entry.heartbeatVisibility !== undefined &&
      selectLegacyHeartbeatVisibility("feishu", entry)?.key !== "heartbeatVisibility"
    ) {
      return;
    }
    if (entry.heartbeatVisibility === undefined) {
      entry.heartbeatVisibility = entry.heartbeat;
      changes.push(`Moved ${path}.heartbeat → ${path}.heartbeatVisibility.`);
    } else {
      changes.push(`Removed ${path}.heartbeat (${path}.heartbeatVisibility already set).`);
    }
    delete entry.heartbeat;
  };
  const defaults = isRecord(channels.defaults) ? channels.defaults : null;
  if (defaults) {
    migrateEntry(defaults, "channels.defaults");
  }
  for (const channelId of Object.keys(channels)) {
    if (!channelId.trim() || isChannelConfigMetadataKey(channelId)) {
      continue;
    }
    visitChannelEntries(raw, channelId, (entry, path) =>
      migrateEntry(entry, path, channelId === "feishu"),
    );
  }
}

function resolveBundledChannelCompatibilityNormalizer(
  channelId: string,
  isDeferred: (pluginId: string) => boolean,
): PluginDoctorCompatibilityNormalizer | undefined {
  if (isDeferred(channelId)) {
    return undefined;
  }
  const contractNormalizer =
    loadBundledChannelDoctorContractApi(channelId)?.normalizeCompatibilityConfig;
  if (typeof contractNormalizer === "function") {
    return contractNormalizer;
  }
  return getBootstrapChannelPlugin(channelId)?.doctor?.normalizeCompatibilityConfig;
}

export type ChannelDoctorCompatibilityOptions = {
  historicalWebhookListeners?: boolean;
  env?: NodeJS.ProcessEnv;
} & (
  | { pluginContracts: false; pluginCompatibility?: never }
  | { pluginContracts?: true; pluginCompatibility: PluginDoctorConfigContracts }
);

export function applyChannelDoctorCompatibilityMigrations(
  cfg: Record<string, unknown>,
  options: ChannelDoctorCompatibilityOptions,
): {
  next: Record<string, unknown>;
  changes: string[];
  warnings?: string[];
} {
  if (options.pluginContracts !== false && options.pluginCompatibility.skippedForDiscovery) {
    return { next: cfg, changes: [] };
  }
  // SAFETY: Compatibility hooks accept legacy config before canonical validation.
  const config = cfg as OpenClawConfig;
  const loadPaths = config.plugins?.load?.paths ?? [];
  if (loadPaths.length > 0) {
    const warning = warnUninspectedPluginDiagnostics(
      discoverConfiguredPluginLoadPaths({ loadPaths, env: options.env }).diagnostics,
      (message) => log.warn(message),
    );
    if (warning) {
      return { next: cfg, changes: [] };
    }
  }
  const changes: string[] = [];
  migrateHeartbeatVisibility(cfg, changes);
  const bundled = applyPluginDoctorCompatibilitySequence(
    config,
    listDoctorConfiguredChannelIds(cfg, { configEntryPolicy: "raw", sort: "codepoint" }).map(
      (channelId) => ({
        pluginId: channelId,
        normalizeCompatibilityConfig: resolveBundledChannelCompatibilityNormalizer(
          channelId,
          options.pluginContracts === false
            ? isPluginDoctorMigrationDeferred
            : options.pluginCompatibility.isDeferred,
        ),
      }),
    ),
  );
  const plugins =
    options.pluginContracts === false
      ? { config: bundled.config, changes: [] }
      : options.pluginCompatibility.applyCompatibilityMigrations(bundled.config);
  const warnings = [...new Set([...(bundled.warnings ?? []), ...(plugins.warnings ?? [])])];
  return {
    next: plugins.config,
    changes: [...changes, ...bundled.changes, ...plugins.changes],
    ...(warnings.length ? { warnings } : {}),
  };
}
