import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { listRawChannelPluginCatalogEntries } from "../../../channels/plugins/catalog.js";
import { resolveIsNixMode } from "../../../config/paths.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { PluginInstallRecord } from "../../../config/types.plugins.js";
import {
  compareOpenClawReleaseVersions,
  parseRegistryNpmSpec,
} from "../../../infra/npm-registry-spec.js";
import { isPathInside } from "../../../infra/path-guards.js";
import {
  normalizeUpdateChannel,
  resolveRegistryUpdateChannel,
} from "../../../infra/update-channels.js";
import { isSourceCheckoutRoot } from "../../../plugins/bundled-dir.js";
import {
  normalizePluginsConfig,
  resolveEffectiveEnableState,
} from "../../../plugins/config-state.js";
import { isBundledPluginInsideDevSourceRoot } from "../../../plugins/dev-source-root.js";
import {
  loadInstalledPluginIndexInstallRecords,
  removePluginInstallRecordFromRecords,
} from "../../../plugins/installed-plugin-index-records.js";
import { createInstalledPluginOwnershipResolver } from "../../../plugins/installed-plugin-package-ownership.js";
import { resolveRetainedManagedNpmInstallPackageInfo } from "../../../plugins/managed-npm-retention.js";
import { loadManifestMetadataSnapshot } from "../../../plugins/manifest-contract-eligibility.js";
import { loadPluginManifestRegistryCore } from "../../../plugins/manifest-registry.js";
import type { PluginPackageInstall } from "../../../plugins/manifest.js";
import {
  isExternallyDistributedPlugin,
  listOfficialExternalPluginCatalogEntries,
  resolveOfficialExternalPluginId,
  resolveOfficialExternalPluginInstall,
  resolveOfficialExternalPluginLabel,
} from "../../../plugins/official-external-plugin-catalog.js";
import {
  CONFIGURED_RUNTIME_PLUGIN_INSTALL_CANDIDATES,
  VERSION_BOUND_RUNTIME_PLUGIN_IDS,
} from "../../../plugins/official-runtime-plugins.js";
import { safeRealpathSync } from "../../../plugins/path-safety.js";
import { isPayloadMissing } from "../../../plugins/payload-verification.js";
import {
  pluginCacheExistsSync,
  readPluginCacheJsonFile,
} from "../../../plugins/plugin-cache-files.js";
import type { PluginMetadataSnapshot } from "../../../plugins/plugin-metadata-snapshot.types.js";
import { resolveProviderInstallCatalogEntries } from "../../../plugins/provider-install-catalog.js";
import {
  buildManagedPluginDependencyStatus,
  normalizePluginDependencySpecs,
} from "../../../plugins/status-dependencies-core.js";
import { resolveUserPath } from "../../../utils.js";
import { resolveCompatibilityHostVersion } from "../../../version.js";
import { collectEffectiveConfiguredChannelOwnerPluginIds } from "./missing-configured-plugin-install.ids.js";
import { shouldDeferConfiguredPluginInstallRepair } from "./update-phase.js";

/** Collects dependency failures only for enabled, canonically recorded npm installs. */
function collectInstalledPluginMissingRequiredDependencies(params: {
  cfg: OpenClawConfig;
  isRepairTarget: (pluginId: string) => boolean;
  snapshot: PluginMetadataSnapshot;
  installRecords: Record<string, PluginInstallRecord>;
  blockedPluginIds?: ReadonlySet<string>;
  resolvePathIdentity: (value: string) => string;
}) {
  const missing = new Map<string, { rootDir: string; missingRequired: string[] }>();
  const config = normalizePluginsConfig(params.cfg.plugins);
  for (const plugin of params.snapshot.plugins) {
    const record = Object.hasOwn(params.installRecords, plugin.id)
      ? params.installRecords[plugin.id]
      : undefined;
    if (
      !params.isRepairTarget(plugin.id) ||
      plugin.origin === "bundled" ||
      params.blockedPluginIds?.has(plugin.id) ||
      record?.source !== "npm" ||
      !record.installPath?.trim() ||
      !record.spec?.trim()
    ) {
      continue;
    }
    const spec = parseRegistryNpmSpec(record.spec);
    if (
      !spec ||
      plugin.packageName !== spec.name ||
      (record.resolvedName && record.resolvedName !== spec.name) ||
      !resolveEffectiveEnableState({
        id: plugin.id,
        origin: plugin.origin,
        config,
        rootConfig: params.cfg,
        enabledByDefault: plugin.enabledByDefault,
        channelIds: plugin.channels,
      }).enabled
    ) {
      continue;
    }
    const rootDir = params.resolvePathIdentity(plugin.rootDir);
    if (rootDir !== params.resolvePathIdentity(record.installPath)) {
      continue;
    }
    const { missing: missingRequired } = buildManagedPluginDependencyStatus({
      rootDir,
      dependencyRootDir:
        resolveRetainedManagedNpmInstallPackageInfo(rootDir)?.projectRoot ?? rootDir,
      ...normalizePluginDependencySpecs({
        dependencies: plugin.packageDependencies,
        optionalDependencies: plugin.packageOptionalDependencies,
      }),
    });
    if (missingRequired.length > 0) {
      missing.set(plugin.id, { rootDir, missingRequired });
    }
  }
  return missing;
}

export type DownloadableInstallCandidate = Pick<
  PluginPackageInstall,
  "npmSpec" | "clawhubSpec" | "expectedIntegrity" | "defaultChoice"
> & {
  pluginId: string;
  label: string;
  trustedSourceLinkedOfficialInstall?: boolean;
  versionBoundToOpenClaw?: boolean;
};

/** Keep doctor diagnostics and actual package repair on the same discovery snapshot. */
export async function resolveConfiguredPluginInstallContext(params: {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  configuredPluginIds: ReadonlySet<string>;
  configuredChannelIds: ReadonlySet<string>;
  blockedPluginIds?: ReadonlySet<string>;
  baselineRecords?: Record<string, PluginInstallRecord>;
  coreVersion?: string;
}) {
  const realpathCache = new Map<string, string>();
  const resolvePathIdentity = (value: string): string => {
    const resolved = path.resolve(resolveUserPath(value, params.env));
    return safeRealpathSync(resolved, realpathCache) ?? resolved;
  };
  const snapshot = loadManifestMetadataSnapshot({ config: params.cfg, env: params.env });
  const currentBundledPlugins = loadPluginManifestRegistryCore({
    config: params.cfg,
    env: params.env,
    installRecords: {},
  }).plugins.filter((plugin) => plugin.origin === "bundled");
  const knownIds = new Set([
    ...snapshot.plugins.filter((plugin) => plugin.origin !== "bundled").map((plugin) => plugin.id),
    ...currentBundledPlugins.map((plugin) => plugin.id),
  ]);
  const configuredChannelOwnerPluginIds = collectEffectiveConfiguredChannelOwnerPluginIds({
    cfg: params.cfg,
    env: params.env,
    snapshot,
    configuredChannelIds: params.configuredChannelIds,
  });
  const isRepairTarget = (pluginId: string) =>
    params.configuredPluginIds.has(pluginId) ||
    params.configuredChannelIds.has(pluginId) ||
    [...configuredChannelOwnerPluginIds.values()].some((ownerIds) => ownerIds.has(pluginId));
  const bundledPluginsById = new Map(
    currentBundledPlugins.flatMap((plugin) => {
      const external = isExternallyDistributedPlugin({
        pluginId: plugin.id,
        packageName: plugin.packageName,
        packageBuild: plugin.packageManifest?.build,
      });
      const sourceCheckout = isBundledPluginInsideDevSourceRoot({
        rootDir: plugin.rootDir,
        env: params.env,
      });
      return !external || sourceCheckout
        ? [
            [
              plugin.id,
              {
                packageName: plugin.packageName,
                preserveExternalInstallRecord: external && sourceCheckout,
              },
            ] as const,
          ]
        : [];
    }),
  );
  const { configuredPluginIds, configuredChannelIds } = params;
  const configuredPluginIdsWithStaleDescriptors = ((): Set<string> => {
    const stalePluginIds = new Set<string>();
    const pluginsById = new Map(snapshot.plugins.map((plugin) => [plugin.id, plugin]));
    for (const diagnostic of snapshot.diagnostics) {
      const pluginId = diagnostic.pluginId?.trim();
      if (!pluginId || !diagnostic.message.includes(MISSING_CHANNEL_CONFIG_DESCRIPTOR_DIAGNOSTIC)) {
        continue;
      }
      const plugin = pluginsById.get(pluginId);
      const ownsConfiguredChannel = plugin?.channels.some((channelId) =>
        configuredChannelIds.has(channelId),
      );
      if (configuredPluginIds.has(pluginId) || ownsConfiguredChannel) {
        stalePluginIds.add(pluginId);
      }
    }
    return stalePluginIds;
  })();
  const records =
    params.baselineRecords ?? (await loadInstalledPluginIndexInstallRecords({ env: params.env }));
  const operatorManagedPluginIds = new Set<string>();
  if (params.cfg.plugins?.load?.paths?.length) {
    const ownership = createInstalledPluginOwnershipResolver(
      { ...snapshot.index, installRecords: records },
      params.env,
    );
    for (const plugin of snapshot.index.plugins) {
      const update = ownership.resolveUpdate(plugin.pluginId);
      if (update.ok && update.value.kind === "operator-managed") {
        operatorManagedPluginIds.add(plugin.pluginId);
        if (update.value.shadowedInstallOwner) {
          operatorManagedPluginIds.add(update.value.shadowedInstallOwner);
        }
      }
    }
  }
  const currentVersion = params.coreVersion ?? resolveCompatibilityHostVersion(params.env);
  const updateChannel = resolveRegistryUpdateChannel({
    configChannel: normalizeUpdateChannel(params.cfg.update?.channel),
    currentVersion,
  });
  const installedPluginIdsWithRepairablePackageDiagnostics = ((): Set<string> => {
    const pluginIds = new Set<string>();
    for (const diagnostic of snapshot.diagnostics) {
      const pluginId = diagnostic.pluginId?.trim();
      if (!pluginId || !Object.hasOwn(records, pluginId)) {
        continue;
      }
      const installPath = records[pluginId]?.installPath;
      // A same-id source copy must never authorize replacing the recorded package.
      if (
        installPath &&
        diagnostic.source &&
        resolvePathIdentity(diagnostic.source) === resolvePathIdentity(installPath) &&
        REPAIRABLE_PACKAGE_ENTRY_DIAGNOSTIC_MARKERS.some((marker) =>
          diagnostic.message.includes(marker),
        )
      ) {
        pluginIds.add(pluginId);
      }
    }
    return pluginIds;
  })();
  const runtimeConfiguredPluginIds = params.configuredPluginIds;
  const installedPluginIdsWithStaleVersionBoundRuntimePackages = ((): Set<string> => {
    const pluginIds = new Set<string>();
    const normalizedCurrentVersion = normalizeOptionalLowercaseString(currentVersion);
    if (!normalizedCurrentVersion) {
      return pluginIds;
    }
    for (const candidate of CONFIGURED_RUNTIME_PLUGIN_INSTALL_CANDIDATES) {
      if (
        !VERSION_BOUND_RUNTIME_PLUGIN_IDS.has(candidate.pluginId) ||
        !runtimeConfiguredPluginIds.has(candidate.pluginId)
      ) {
        continue;
      }
      const record = records[candidate.pluginId];
      if (!record) {
        continue;
      }
      const plugin =
        snapshot.byPluginId?.get(candidate.pluginId) ??
        snapshot.plugins.find((entry) => entry.id === candidate.pluginId);
      const installedVersion = normalizeOptionalLowercaseString(
        record.resolvedVersion ?? record.version ?? plugin?.packageVersion ?? plugin?.version,
      );
      if (!installedVersion) {
        continue;
      }
      const comparison = compareOpenClawReleaseVersions(installedVersion, normalizedCurrentVersion);
      if (comparison === null ? installedVersion !== normalizedCurrentVersion : comparison < 0) {
        pluginIds.add(candidate.pluginId);
      }
    }
    return pluginIds;
  })();
  const installedPluginMissingRequiredDependencies =
    collectInstalledPluginMissingRequiredDependencies({
      cfg: params.cfg,
      isRepairTarget,
      snapshot,
      installRecords: records,
      blockedPluginIds: params.blockedPluginIds,
      resolvePathIdentity,
    });
  const installedPluginIdsWithRepairablePackages = new Set([
    ...installedPluginIdsWithRepairablePackageDiagnostics,
    ...installedPluginIdsWithStaleVersionBoundRuntimePackages,
    ...installedPluginMissingRequiredDependencies.keys(),
  ]);
  // Hollow packages need the recorded updater's fresh-generation path, not direct replacement.
  const repairableConfiguredPluginIds = new Set(
    [...installedPluginIdsWithRepairablePackages].filter(
      (pluginId) =>
        !installedPluginMissingRequiredDependencies.has(pluginId) && isRepairTarget(pluginId),
    ),
  );
  const officialReplacementPluginIds = new Set(
    repairableConfiguredPluginIds.size === 0
      ? []
      : collectDownloadableInstallCandidates({
          ...params,
          configuredChannelOwnerPluginIds,
          missingPluginIds: repairableConfiguredPluginIds,
        })
          .filter(
            (candidate) =>
              repairableConfiguredPluginIds.has(candidate.pluginId) &&
              candidate.trustedSourceLinkedOfficialInstall,
          )
          .map((candidate) => candidate.pluginId),
  );
  const configuredLoadPathIdentities = new Set(
    snapshot.discovery?.candidates
      .filter((candidate) => candidate.configSelected)
      .flatMap((candidate) => [candidate.rootDir, candidate.source])
      .map(resolvePathIdentity),
  );
  const configuredLoadPathPluginsById = new Map<string, string>();
  for (const plugin of snapshot.plugins) {
    if (
      plugin.origin === "config" ||
      (configuredLoadPathIdentities.size > 0 &&
        [plugin.rootDir, plugin.source].some((value) =>
          configuredLoadPathIdentities.has(resolvePathIdentity(value)),
        ))
    ) {
      configuredLoadPathPluginsById.set(plugin.id, plugin.rootDir);
    }
  }
  const stalePathInstallPluginIds = new Set<string>();
  for (const [pluginId, record] of Object.entries(records)) {
    if (installedPluginIdsWithRepairablePackages.has(pluginId)) {
      continue;
    }
    const configPluginRoot = configuredLoadPathPluginsById.get(pluginId);
    const recordedPaths = [record.installPath, record.sourcePath].filter((value): value is string =>
      Boolean(value?.trim()),
    );
    if (!configPluginRoot || record.source !== "path" || recordedPaths.length === 0) {
      continue;
    }
    const configRootIdentity = resolvePathIdentity(configPluginRoot);
    if (
      isPayloadMissing(params.env, record.installPath) &&
      recordedPaths.every((value) => resolvePathIdentity(value) !== configRootIdentity)
    ) {
      stalePathInstallPluginIds.add(pluginId);
    }
  }
  let effectiveRecords = records;
  for (const pluginId of stalePathInstallPluginIds) {
    effectiveRecords = removePluginInstallRecordFromRecords(effectiveRecords, pluginId);
  }
  const loadPathIdentities = (params.cfg.plugins?.load?.paths ?? [])
    .filter((value) => value.trim())
    .map(resolvePathIdentity);
  const currentBundledPluginIds = new Set(currentBundledPlugins.map((plugin) => plugin.id));
  const normalizedPluginsConfig = normalizePluginsConfig(params.cfg.plugins);
  const sourceCheckoutReplacements = new Map<string, string>();
  for (const [pluginId, record] of Object.entries(effectiveRecords)) {
    if (
      record.source !== "path" ||
      currentBundledPluginIds.has(pluginId) ||
      operatorManagedPluginIds.has(pluginId) ||
      configuredLoadPathPluginsById.has(pluginId) ||
      params.blockedPluginIds?.has(pluginId) ||
      !isRepairTarget(pluginId)
    ) {
      continue;
    }
    const recordedDirs = [record.installPath, record.sourcePath]
      .filter((value): value is string => Boolean(value?.trim()))
      .map(resolvePathIdentity);
    const pluginDir = recordedDirs[0];
    if (
      !pluginDir ||
      recordedDirs.some(
        (dir) =>
          path.basename(dir) !== pluginId ||
          path.basename(path.dirname(dir)) !== "extensions" ||
          !isGitSourceCheckoutRoot(path.dirname(path.dirname(dir))),
      ) ||
      loadPathIdentities.some(
        (loadPath) => isPathInside(loadPath, pluginDir) || isPathInside(pluginDir, loadPath),
      ) ||
      isBundledPluginInsideDevSourceRoot({ rootDir: pluginDir, env: params.env }) ||
      !listOfficialExternalPluginCatalogEntries().some(
        (entry) =>
          resolveOfficialExternalPluginId(entry) === pluginId &&
          Boolean(resolveOfficialExternalPluginInstall(entry)),
      ) ||
      !resolveEffectiveEnableState({
        id: pluginId,
        origin: "global",
        config: normalizedPluginsConfig,
        rootConfig: params.cfg,
      }).enabled
    ) {
      continue;
    }
    sourceCheckoutReplacements.set(pluginId, pluginDir);
  }
  return {
    knownIds,
    configuredChannelOwnerPluginIds,
    bundledPluginsById,
    configuredPluginIdsWithStaleDescriptors,
    operatorManagedPluginIds,
    stalePathInstallPluginIds,
    records: effectiveRecords,
    persistedRecords: records,
    updateChannel,
    installedPluginIdsWithRepairablePackageDiagnostics,
    installedPluginIdsWithStaleVersionBoundRuntimePackages,
    installedPluginIdsWithRepairablePackages,
    installedPluginMissingRequiredDependencies,
    officialReplacementPluginIds,
    sourceCheckoutReplacements,
    collectDeferredRepairs(currentRecords: Record<string, PluginInstallRecord>) {
      const pluginIds = new Set(
        shouldDeferConfiguredPluginInstallRepair(params.env)
          ? [
              ...collectUpdateDeferredPluginIds({ ...params, configuredChannelOwnerPluginIds }),
            ].filter((pluginId) => !operatorManagedPluginIds.has(pluginId))
          : [],
      );
      const repairPluginIds = [...pluginIds].filter((pluginId) => {
        const record = currentRecords[pluginId];
        return (
          record &&
          (isPayloadMissing(params.env, record.installPath) ||
            installedPluginMissingRequiredDependencies.has(pluginId) ||
            sourceCheckoutReplacements.has(pluginId))
        );
      });
      return { pluginIds, repairPluginIds };
    },
    collectRecordedRepairs(
      currentRecords: Record<string, PluginInstallRecord>,
      deferredPluginIds: ReadonlySet<string>,
      driftedPluginIds?: ReadonlySet<string>,
    ) {
      return Object.entries(effectiveRecords).filter(
        ([pluginId]) =>
          !operatorManagedPluginIds.has(pluginId) &&
          !deferredPluginIds.has(pluginId) &&
          !officialReplacementPluginIds.has(pluginId) &&
          !sourceCheckoutReplacements.has(pluginId) &&
          Object.hasOwn(currentRecords, pluginId) &&
          !bundledPluginsById.has(pluginId) &&
          ((params.configuredPluginIds.has(pluginId) &&
            (!knownIds.has(pluginId) ||
              isPayloadMissing(params.env, currentRecords[pluginId]?.installPath))) ||
            configuredPluginIdsWithStaleDescriptors.has(pluginId) ||
            installedPluginIdsWithRepairablePackages.has(pluginId) ||
            driftedPluginIds?.has(pluginId)),
      );
    },
    collectInstallCandidates(
      currentRecords: Record<string, PluginInstallRecord>,
      deferredPluginIds: ReadonlySet<string>,
    ) {
      if (resolveIsNixMode(params.env)) {
        return [];
      }
      const missingPluginIds = [...params.configuredPluginIds].filter((pluginId) => {
        if (operatorManagedPluginIds.has(pluginId) || deferredPluginIds.has(pluginId)) {
          return false;
        }
        const hasRecord = Object.hasOwn(currentRecords, pluginId);
        return (
          !bundledPluginsById.has(pluginId) &&
          (hasRecord
            ? isPayloadMissing(params.env, currentRecords[pluginId]?.installPath)
            : !knownIds.has(pluginId))
        );
      });
      return collectDownloadableInstallCandidates({
        ...params,
        configuredChannelOwnerPluginIds,
        missingPluginIds: new Set([
          ...missingPluginIds,
          ...officialReplacementPluginIds,
          ...sourceCheckoutReplacements.keys(),
        ]),
        blockedPluginIds: new Set([
          ...(params.blockedPluginIds ?? []),
          ...deferredPluginIds,
          ...operatorManagedPluginIds,
        ]),
      });
    },
  };
}

function isGitSourceCheckoutRoot(root: string): boolean {
  const packageJson = readPluginCacheJsonFile(path.join(root, "package.json"));
  return (
    packageJson.ok &&
    isRecord(packageJson.value) &&
    packageJson.value.name === "openclaw" &&
    pluginCacheExistsSync(path.join(root, ".git")) &&
    isSourceCheckoutRoot(root)
  );
}

const MISSING_CHANNEL_CONFIG_DESCRIPTOR_DIAGNOSTIC = "without channelConfigs metadata";
const REPAIRABLE_PACKAGE_ENTRY_DIAGNOSTIC_MARKERS = [
  "extension entry not found",
  "extension entry escapes package directory",
  "extension entry unreadable",
  "requires compiled runtime output",
] as const;

export function collectDownloadableInstallCandidates(params: {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  missingPluginIds: ReadonlySet<string>;
  configuredPluginIds: ReadonlySet<string>;
  configuredChannelIds: ReadonlySet<string>;
  configuredChannelOwnerPluginIds?: ReadonlyMap<string, ReadonlySet<string>>;
  blockedPluginIds?: ReadonlySet<string>;
}): DownloadableInstallCandidate[] {
  const { configuredPluginIds, configuredChannelIds } = params;
  if (
    params.missingPluginIds.size === 0 &&
    configuredPluginIds.size === 0 &&
    configuredChannelIds.size === 0
  ) {
    return [];
  }
  const candidates = new Map<string, DownloadableInstallCandidate>();
  function setDownloadableInstallCandidate(candidate: {
    pluginId: string;
    label: string;
    install: PluginPackageInstall;
    trustedSourceLinkedOfficialInstall?: boolean;
  }): void {
    const npmSpec = candidate.install.npmSpec?.trim();
    const clawhubSpec = candidate.install.clawhubSpec?.trim();
    if (!npmSpec && !clawhubSpec) {
      return;
    }
    candidates.set(candidate.pluginId, {
      pluginId: candidate.pluginId,
      label: candidate.label,
      ...(npmSpec ? { npmSpec } : {}),
      ...(clawhubSpec ? { clawhubSpec } : {}),
      ...(candidate.install.expectedIntegrity
        ? { expectedIntegrity: candidate.install.expectedIntegrity }
        : {}),
      ...(candidate.trustedSourceLinkedOfficialInstall
        ? { trustedSourceLinkedOfficialInstall: true }
        : {}),
      ...(candidate.install.defaultChoice
        ? { defaultChoice: candidate.install.defaultChoice }
        : {}),
    });
  }
  const isRequestedPlugin = (pluginId: string) =>
    configuredPluginIds.has(pluginId) || params.missingPluginIds.has(pluginId);

  for (const entry of listRawChannelPluginCatalogEntries({
    env: params.env,
    excludeWorkspace: true,
  })) {
    if (entry.origin === "bundled") {
      continue;
    }
    const pluginId = entry.pluginId ?? entry.id;
    const channelId = normalizeOptionalLowercaseString(entry.id);
    if (params.blockedPluginIds?.has(pluginId)) {
      continue;
    }
    const selectedOnlyByChannel =
      !isRequestedPlugin(pluginId) &&
      (channelId ? configuredChannelIds.has(channelId) : configuredChannelIds.has(entry.id));
    const configuredChannelOwnerPluginIds = channelId
      ? params.configuredChannelOwnerPluginIds?.get(channelId)
      : undefined;
    if (
      selectedOnlyByChannel &&
      configuredChannelOwnerPluginIds &&
      configuredChannelOwnerPluginIds.size > 0 &&
      !configuredChannelOwnerPluginIds.has(pluginId)
    ) {
      continue;
    }
    if (!isRequestedPlugin(pluginId) && !configuredChannelIds.has(entry.id)) {
      continue;
    }
    setDownloadableInstallCandidate({
      pluginId,
      label: entry.meta.label,
      install: entry.install,
      trustedSourceLinkedOfficialInstall: entry.trustedSourceLinkedOfficialInstall,
    });
  }

  for (const entry of resolveProviderInstallCatalogEntries({
    config: params.cfg,
    env: params.env,
    includeUntrustedWorkspacePlugins: false,
  })) {
    if (!isRequestedPlugin(entry.pluginId) || params.blockedPluginIds?.has(entry.pluginId)) {
      continue;
    }
    setDownloadableInstallCandidate({
      pluginId: entry.pluginId,
      label: entry.label,
      install: entry.install,
      trustedSourceLinkedOfficialInstall: entry.origin === "bundled",
    });
  }

  for (const entry of listOfficialExternalPluginCatalogEntries()) {
    const pluginId = resolveOfficialExternalPluginId(entry);
    if (!pluginId || candidates.has(pluginId) || params.blockedPluginIds?.has(pluginId)) {
      continue;
    }
    if (!isRequestedPlugin(pluginId)) {
      continue;
    }
    const install = resolveOfficialExternalPluginInstall(entry);
    if (!install) {
      continue;
    }
    setDownloadableInstallCandidate({
      pluginId,
      label: resolveOfficialExternalPluginLabel(entry),
      install,
      trustedSourceLinkedOfficialInstall: true,
    });
  }

  for (const entry of CONFIGURED_RUNTIME_PLUGIN_INSTALL_CANDIDATES) {
    if (!isRequestedPlugin(entry.pluginId) || params.blockedPluginIds?.has(entry.pluginId)) {
      continue;
    }
    const existing = candidates.get(entry.pluginId);
    if (existing && entry.versionBoundToOpenClaw) {
      candidates.set(entry.pluginId, { ...existing, versionBoundToOpenClaw: true });
    } else if (!existing) {
      candidates.set(entry.pluginId, entry);
    }
  }

  return [...candidates.values()].toSorted((left, right) =>
    left.pluginId.localeCompare(right.pluginId),
  );
}

export function collectUpdateDeferredPluginIds(
  params: Omit<Parameters<typeof collectDownloadableInstallCandidates>[0], "missingPluginIds"> & {
    env: NodeJS.ProcessEnv;
  },
): Set<string> {
  const pluginIds = new Set(params.configuredPluginIds);
  for (const candidate of collectDownloadableInstallCandidates({
    ...params,
    missingPluginIds: new Set(),
  })) {
    pluginIds.add(candidate.pluginId);
  }
  return pluginIds;
}
