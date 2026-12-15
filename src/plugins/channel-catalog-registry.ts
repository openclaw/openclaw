import { normalizeOptionalString as resolveOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  getCurrentPluginMetadataSnapshotState,
  getGatewayPluginMetadataSnapshot,
} from "./current-plugin-metadata-state.js";
import { discoverOpenClawPlugins, type PluginDiscoveryResult } from "./discovery.js";
import { loadInstalledPluginIndexInstallRecordsSync } from "./installed-plugin-index-record-reader.js";
import { resolveInstalledPluginIndexStorePath } from "./installed-plugin-index-store-path.js";
import { resolvePluginTrust } from "./installed-plugin-record-match.js";
import type { PluginPackageChannel, PluginPackageInstall } from "./manifest.js";
import { resolvePluginMetadataEnvFingerprint } from "./plugin-metadata-env.js";
import type { PluginOrigin } from "./plugin-origin.types.js";

const log = createSubsystemLogger("plugins/channel-catalog");

export type PluginChannelCatalogEntry = {
  pluginId: string;
  origin: PluginOrigin;
  packageName?: string;
  workspaceDir?: string;
  rootDir: string;
  channel: PluginPackageChannel;
  install?: PluginPackageInstall;
  trustedOfficialInstall?: boolean;
};

type ChannelCatalogParams = {
  origin?: PluginOrigin;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  extraPaths?: string[];
  installRecords?: Record<string, PluginInstallRecord>;
  discovery?: PluginDiscoveryResult;
};

export function listChannelCatalogEntries(
  params: ChannelCatalogParams = {},
): PluginChannelCatalogEntry[] {
  let discovery = params.discovery;
  const installRecords =
    params.installRecords ?? (discovery ? undefined : resolveInstallRecords(params));
  if (!discovery) {
    discovery = discoverOpenClawPlugins({
      workspaceDir: params.workspaceDir,
      env: params.env,
      extraPaths: params.extraPaths,
      ...(installRecords && Object.keys(installRecords).length > 0 ? { installRecords } : {}),
    });
  }
  return discovery.candidates.flatMap((candidate) => {
    if (params.origin && candidate.origin !== params.origin) {
      return [];
    }
    const channel = candidate.packageManifest?.channel;
    if (!channel?.id) {
      return [];
    }
    const pluginId =
      resolveOptionalString(candidate.bundledManifest?.id) ??
      resolveOptionalString(candidate.bundledManifestId) ??
      resolveOptionalString(candidate.packageManifest?.plugin?.id) ??
      resolveOptionalString(candidate.idHint);
    if (!pluginId) {
      return [];
    }
    const trusted =
      installRecords &&
      resolvePluginTrust({
        candidate,
        installRecords,
        env: params.env ?? process.env,
        registryPath: resolveInstalledPluginIndexStorePath({ env: params.env }),
      }).reason === "trusted-official";
    return [
      {
        pluginId,
        ...(trusted ? { trustedOfficialInstall: true } : {}),
        origin: candidate.origin,
        packageName: candidate.packageName,
        workspaceDir: candidate.workspaceDir,
        rootDir: candidate.rootDir,
        channel,
        ...(candidate.packageManifest?.install
          ? { install: candidate.packageManifest.install }
          : {}),
      },
    ];
  });
}

function resolveInstallRecords(
  params: ChannelCatalogParams,
): Record<string, PluginInstallRecord> | undefined {
  if (params.installRecords || params.origin === "bundled") {
    return params.installRecords;
  }
  const snapshot = getGatewayPluginMetadataSnapshot();
  if (
    snapshot &&
    getCurrentPluginMetadataSnapshotState().envFingerprint ===
      resolvePluginMetadataEnvFingerprint(params.env)
  ) {
    return snapshot.index.installRecords;
  }
  try {
    return loadInstalledPluginIndexInstallRecordsSync(params.env ? { env: params.env } : {});
  } catch (error) {
    log.warn(
      "Channel catalog could not load plugin installation records; installed channels may be missing. Run openclaw doctor to inspect plugin state.",
      { error },
    );
    return undefined;
  }
}
