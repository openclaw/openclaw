import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveConfiguredChannelPresencePolicy } from "./channel-plugin-ids.js";
import { normalizePluginsConfig } from "./config-state.js";
import type { PluginManifestRecord } from "./manifest-registry.js";
import {
  getOfficialExternalPluginCatalogEntry,
  getOfficialExternalPluginCatalogEntryForPackage,
  getOfficialExternalPluginCatalogManifest,
  isExternallyDistributedPlugin,
  resolveOfficialExternalPluginId,
  resolveOfficialExternalPluginInstallSources,
  resolveOfficialExternalPluginLabel,
  type OfficialExternalPluginCatalogEntry,
} from "./official-external-plugin-catalog.js";

export type OfficialExternalPluginRepairHint = {
  pluginId: string;
  channelId?: string;
  label: string;
  installSpec: string;
  installCommand: string;
  doctorFixCommand: string;
  repairHint: string;
};

type MissingOfficialExternalChannelPluginRepairHint = OfficialExternalPluginRepairHint & {
  channelId: string;
};

export function tracksPluginDependencyStatus(candidate: {
  origin: string;
  pluginId: string;
  packageName?: string;
  packageBuild?: { bundledDist?: boolean };
}): boolean {
  return candidate.origin !== "bundled" || isExternallyDistributedPlugin(candidate);
}

export function resolveExternalPluginRuntimeDependencyRepairHint(candidate: {
  origin: string;
  pluginId: string;
  packageName?: string;
  packageBuild?: { bundledDist?: boolean };
}): string | undefined {
  if (!tracksPluginDependencyStatus(candidate)) {
    return undefined;
  }
  const entry = getOfficialExternalPluginCatalogEntryForPackage(candidate.packageName);
  const hint =
    entry && resolveOfficialExternalPluginId(entry) === candidate.pluginId
      ? buildOfficialExternalPluginRepairHint(entry, candidate.pluginId)
      : null;
  return hint
    ? `runtime dependencies are missing for externally distributed plugin ${hint.label}; ${hint.repairHint}`
    : `runtime dependencies are missing for externally distributed plugin ${candidate.pluginId}; reinstall or update the plugin package, then restart the Gateway.`;
}

export function resolveOfficialExternalPluginRepairHint(
  pluginIdOrChannelId: string,
): OfficialExternalPluginRepairHint | null {
  const entry = getOfficialExternalPluginCatalogEntry(pluginIdOrChannelId);
  return entry ? buildOfficialExternalPluginRepairHint(entry, pluginIdOrChannelId) : null;
}

function buildOfficialExternalPluginRepairHint(
  entry: OfficialExternalPluginCatalogEntry,
  pluginIdOrChannelId: string,
): OfficialExternalPluginRepairHint | null {
  const installSource = resolveOfficialExternalPluginInstallSources(entry)[0];
  if (!installSource) {
    return null;
  }
  const installSpec = installSource.spec;
  const manifest = getOfficialExternalPluginCatalogManifest(entry);
  const pluginId = resolveOfficialExternalPluginId(entry) ?? pluginIdOrChannelId.trim();
  const channelId = manifest?.channel?.id?.trim();
  const label = resolveOfficialExternalPluginLabel(entry);
  const installTarget = installSource.source === "npm" ? `npm:${installSpec}` : installSpec;
  const installCommand = `openclaw plugins install ${installTarget}`;
  const doctorFixCommand = "openclaw doctor --fix";
  return {
    pluginId,
    ...(channelId ? { channelId } : {}),
    label,
    installSpec,
    installCommand,
    doctorFixCommand,
    repairHint: `Install the official external plugin with: ${installCommand}, or run: ${doctorFixCommand}.`,
  };
}

type MissingOfficialExternalChannelPluginRepairHintParams = {
  config: OpenClawConfig;
  activationSourceConfig?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  manifestRecords?: readonly PluginManifestRecord[];
};

export function resolveMissingOfficialExternalChannelPluginRepairHints(
  params: MissingOfficialExternalChannelPluginRepairHintParams & {
    channelIds: readonly string[];
  },
): MissingOfficialExternalChannelPluginRepairHint[] {
  if (params.channelIds.length === 0) {
    return [];
  }
  const policiesByChannelId = new Map(
    resolveConfiguredChannelPresencePolicy({
      config: params.config,
      activationSourceConfig: params.activationSourceConfig,
      workspaceDir: params.workspaceDir,
      env: params.env,
      includePersistedAuthState: false,
      manifestRecords: params.manifestRecords,
    }).map((entry) => [entry.channelId, entry]),
  );
  const { deny } = normalizePluginsConfig(params.config.plugins);
  return params.channelIds.flatMap((channelId) => {
    const hint = resolveOfficialExternalPluginRepairHint(channelId);
    if (!hint?.channelId || hint.channelId !== channelId || deny.includes(hint.pluginId)) {
      return [];
    }
    const policy = policiesByChannelId.get(hint.channelId);
    return policy &&
      !policy.effective &&
      policy.blockedReasons.length === 1 &&
      policy.blockedReasons[0] === "no-channel-owner"
      ? [{ ...hint, channelId: hint.channelId }]
      : [];
  });
}

export function resolveMissingOfficialExternalChannelPluginRepairHint(
  params: MissingOfficialExternalChannelPluginRepairHintParams & { channelId: string },
): MissingOfficialExternalChannelPluginRepairHint | null {
  return (
    resolveMissingOfficialExternalChannelPluginRepairHints({
      ...params,
      channelIds: [params.channelId],
    })[0] ?? null
  );
}
