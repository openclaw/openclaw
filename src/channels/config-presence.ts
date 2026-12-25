import fs from "node:fs";
import os from "node:os";
import {
  hasNonEmptyString,
  normalizeOptionalLowercaseString,
} from "@openclaw/normalization-core/string-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { hasMeaningfulChannelConfig } from "../config/channel-config-activation.js";
import { resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginDiscoveryResult } from "../plugins/discovery.js";
import { listOfficialExternalChannelEnvVars } from "../plugins/official-external-plugin-catalog.js";
import { isRecord } from "../utils.js";
import { isChannelConfigMetadataKey } from "./config-metadata.js";
import type { AmbientEnvTriggerPolicy } from "./config-presence.types.js";
import { listBundledChannelIds } from "./plugins/bundled-ids.js";
import {
  hasBundledChannelPackageState,
  hasBundledChannelPackageStateAsync,
  listBundledChannelIdsForPackageState,
} from "./plugins/package-state-probes.js";

export { hasMeaningfulChannelConfig } from "../config/channel-config-activation.js";

export type { AmbientEnvTriggerPolicy } from "./config-presence.types.js";

type ChannelPresenceOptions = {
  channelIds?: readonly string[];
  persistedAuthChannelIds?: ReadonlySet<string>;
  discovery?: PluginDiscoveryResult;
  includePersistedAuthState?: boolean;
  ambientEnvTriggers?: AmbientEnvTriggerPolicy;
};

export type ChannelPresenceSignalSource = "config" | "env" | "persisted-auth";

export type ChannelPresenceSignal = {
  channelId: string;
  source: ChannelPresenceSignalSource;
};

export function listExplicitlyDisabledChannelIdsForConfig(cfg: OpenClawConfig): string[] {
  const channels = isRecord(cfg.channels) ? cfg.channels : null;
  if (!channels) {
    return [];
  }
  return Object.entries(channels)
    .filter(([, value]) => isRecord(value) && value.enabled === false)
    .map(([channelId]) => channelId.trim())
    .filter((channelId) => channelId && !isChannelConfigMetadataKey(channelId))
    .map((channelId) => normalizeOptionalLowercaseString(channelId))
    .filter((channelId): channelId is string => Boolean(channelId));
}

function listChannelEnvPrefixes(channelIds: readonly string[]) {
  return channelIds.map((channelId) => ({
    prefix: `${channelId.replace(/[^a-z0-9]+/gi, "_").toUpperCase()}_`,
    channelId,
  }));
}

export function listPotentialConfiguredChannelIds(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv = process.env,
  options: ChannelPresenceOptions = {},
): string[] {
  return uniqueStrings(
    listPotentialConfiguredChannelPresenceSignals(cfg, env, options).map(
      (signal) => signal.channelId,
    ),
  );
}

export function listPotentialConfiguredChannelPresenceSignals(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv = process.env,
  options: ChannelPresenceOptions = {},
): ChannelPresenceSignal[] {
  const signals = new Map<string, ChannelPresenceSignal>();
  const addSignal = (rawChannelId: string, source: ChannelPresenceSignalSource) => {
    const channelId = rawChannelId.trim();
    if (!channelId || isChannelConfigMetadataKey(channelId)) {
      return;
    }
    const key = `${source}:${channelId}`;
    if (!signals.has(key)) {
      signals.set(key, { channelId, source });
    }
  };
  const channels = isRecord(cfg.channels) ? cfg.channels : null;
  if (channels) {
    for (const [key, value] of Object.entries(channels)) {
      if (isChannelConfigMetadataKey(key)) {
        continue;
      }
      if (hasMeaningfulChannelConfig(value, key)) {
        addSignal(key, "config");
      }
    }
  }

  if (options.ambientEnvTriggers !== "suppress") {
    const scopedChannelIds = options.channelIds
      ? new Set(
          options.channelIds
            .map((channelId) => normalizeOptionalLowercaseString(channelId))
            .filter((channelId): channelId is string => Boolean(channelId)),
        )
      : undefined;
    const channelEnvPrefixes = listChannelEnvPrefixes(
      options.channelIds ?? listBundledChannelIds(env, options.discovery),
    );
    const officialExternalChannelEnvVars = listOfficialExternalChannelEnvVars().filter(
      ({ channelId }) => !scopedChannelIds || scopedChannelIds.has(channelId),
    );
    for (const key of Object.keys(env)) {
      let configured: boolean | undefined;
      for (const { prefix, channelId } of channelEnvPrefixes) {
        if (key.startsWith(prefix) && (configured ??= hasNonEmptyString(env[key]))) {
          addSignal(channelId, "env");
        }
      }
      for (const { channelId, envVars } of officialExternalChannelEnvVars) {
        if (envVars.includes(key) && (configured ??= hasNonEmptyString(env[key]))) {
          addSignal(channelId, "env");
        }
      }
    }
  }

  if (
    options.includePersistedAuthState !== false &&
    fs.existsSync(resolveStateDir(env, os.homedir))
  ) {
    for (const channelId of listBundledChannelIdsForPackageState(
      "persistedAuthState",
      options.discovery,
    )) {
      if (
        options.persistedAuthChannelIds &&
        !options.persistedAuthChannelIds.has(normalizeOptionalLowercaseString(channelId) ?? "")
      ) {
        continue;
      }
      if (
        hasBundledChannelPackageState({
          metadataKey: "persistedAuthState",
          channelId,
          cfg,
          env,
          discovery: options.discovery,
        })
      ) {
        addSignal(channelId, "persisted-auth");
      }
    }
  }

  return [...signals.values()];
}

export async function listPotentialConfiguredChannelPresenceSignalsAsync(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv = process.env,
  options: ChannelPresenceOptions = {},
): Promise<ChannelPresenceSignal[]> {
  const signals = listPotentialConfiguredChannelPresenceSignals(cfg, env, {
    ...options,
    includePersistedAuthState: false,
  });
  const persistedChannelIds = new Set<string>();
  if (
    options.includePersistedAuthState === false ||
    options.persistedAuthChannelIds?.size === 0 ||
    !fs.existsSync(resolveStateDir(env, os.homedir))
  ) {
    return signals;
  }
  for (const channelId of listBundledChannelIdsForPackageState(
    "persistedAuthState",
    options.discovery,
  )) {
    const normalizedChannelId = channelId.trim();
    if (
      !normalizedChannelId ||
      isChannelConfigMetadataKey(normalizedChannelId) ||
      persistedChannelIds.has(normalizedChannelId)
    ) {
      continue;
    }
    if (
      options.persistedAuthChannelIds &&
      !options.persistedAuthChannelIds.has(normalizeOptionalLowercaseString(channelId) ?? "")
    ) {
      continue;
    }
    if (
      await hasBundledChannelPackageStateAsync({
        metadataKey: "persistedAuthState",
        channelId,
        cfg,
        env,
        discovery: options.discovery,
      })
    ) {
      persistedChannelIds.add(normalizedChannelId);
      signals.push({ channelId: normalizedChannelId, source: "persisted-auth" });
    }
  }
  return signals;
}
