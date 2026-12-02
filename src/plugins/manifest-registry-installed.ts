/** Builds manifest registry records from installed plugin index snapshots. */
import path from "node:path";
import { isRecord, omitUndefinedFields } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalString,
  readStringValue,
} from "@openclaw/normalization-core/string-coerce";
import { normalizeOptionalTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import {
  resolveChannelSetupFieldCliAttributeName,
  type ChannelSetupFieldMetadata,
} from "../channels/plugins/setup-contract.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { resolveBundledPluginsDir } from "./bundled-dir.js";
import { listBundledSourceOverlayDirs } from "./bundled-source-overlays.js";
import { recordPluginCandidateInstallOwner } from "./candidate-install-owner.js";
import { discoverConfiguredPluginLoadPaths, type PluginCandidate } from "./discovery.js";
import { shouldRejectHardlinkedPluginFiles } from "./hardlink-policy.js";
import { getInstalledPluginIndexFacts } from "./installed-plugin-index-facts.js";
import { hashStableJson } from "./installed-plugin-index-hash.js";
import {
  isInstalledPluginIndexInstallOwnerAmbiguous,
  resolveInstalledPluginIndexInstallOwner,
} from "./installed-plugin-index-install-owner.js";
import type { InstalledPluginIndex, InstalledPluginIndexRecord } from "./installed-plugin-index.js";
import {
  extractPluginInstallRecordsFromInstalledPluginIndex,
  projectInstalledPackIndex,
} from "./installed-plugin-index.js";
import {
  normalizeManifestObjectList,
  optionalManifestFields,
} from "./manifest-capability-normalizers.js";
import {
  loadPluginManifestRegistryCore,
  type PluginManifestRecord,
  type PluginManifestRegistry,
  type BundledChannelConfigCollector,
} from "./manifest-registry.js";
import {
  DEFAULT_PLUGIN_ENTRY_CANDIDATES,
  getPackageManifestMetadata,
  normalizeManifestChannelCommandDefaults,
  type OpenClawPackageManifest,
  type PluginPackageChannel,
  type PluginPackageChannelCliOption,
} from "./manifest.js";
import { readPackEntryAlias, recordPackEntryAlias } from "./pack-entry-alias.js";
import {
  parsePluginCacheJson,
  pluginCacheExistsSync,
  pluginCacheRealpathSync,
  readPluginCacheFile,
} from "./plugin-cache-files.js";
import { getPluginCache } from "./plugin-cache.js";
import { tracePluginLifecyclePhase } from "./plugin-lifecycle-trace.js";
import { createPackEntryRecordNormalizer } from "./plugin-manifest-id-normalizer.js";
import { normalizePluginDependencySpecs } from "./status-dependencies-core.js";
import type { PluginDependencySpecMap } from "./status-dependencies.types.js";

type InstalledPackageMetadata = {
  packageDescription?: string;
  packageManifest?: OpenClawPackageManifest;
  packageDependencies?: PluginDependencySpecMap;
  packageOptionalDependencies?: PluginDependencySpecMap;
};

export function resolveInstalledManifestRegistryIndexFingerprint(
  index: InstalledPluginIndex,
): string {
  const facts = getInstalledPluginIndexFacts(index);
  const cached = facts?.fingerprint;
  if (cached) {
    return cached;
  }
  // The immutable installed inventory owns freshness; lifecycle clears publish
  // a replacement instead of polling manifests or package paths on hot reads.
  const fingerprint = hashStableJson({
    version: index.version,
    hostContractVersion: index.hostContractVersion,
    compatRegistryVersion: index.compatRegistryVersion,
    migrationVersion: index.migrationVersion,
    policyHash: index.policyHash,
    installRecords: index.installRecords,
    diagnostics: index.diagnostics,
    // Admission receipts and build stamps do not change selection or registration identity.
    plugins: index.plugins.map(
      ({
        doctorContractFile: _doctorContractFile,
        sourceAdmissions: _sourceAdmissions,
        packageBuild,
        ...plugin
      }) => ({
        ...plugin,
        ...(packageBuild?.bundledDist === undefined
          ? {}
          : { packageBuild: { bundledDist: packageBuild.bundledDist } }),
      }),
    ),
  });
  if (facts) {
    facts.fingerprint = fingerprint;
  }
  return fingerprint;
}

function resolveInstalledPluginRootDir(record: InstalledPluginIndexRecord): string {
  return record.rootDir || path.dirname(record.manifestPath || process.cwd());
}

function resolveFallbackPluginSource(record: InstalledPluginIndexRecord): string {
  const rootDir = resolveInstalledPluginRootDir(record);
  for (const entry of DEFAULT_PLUGIN_ENTRY_CANDIDATES) {
    const candidate = path.join(rootDir, entry);
    if (pluginCacheExistsSync(candidate)) {
      return candidate;
    }
  }
  return path.join(rootDir, DEFAULT_PLUGIN_ENTRY_CANDIDATES[0]);
}

function normalizePackageChannelExposure(
  exposure: unknown,
): PluginPackageChannel["exposure"] | undefined {
  if (!isRecord(exposure)) {
    return undefined;
  }
  const normalized: NonNullable<PluginPackageChannel["exposure"]> = {};
  for (const key of ["configured", "setup", "docs"] as const) {
    if (typeof exposure[key] === "boolean") {
      normalized[key] = exposure[key];
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizePackageChannelConfiguredState(
  configuredState: unknown,
): PluginPackageChannel["configuredState"] | undefined {
  if (!isRecord(configuredState)) {
    return undefined;
  }
  return optionalManifestFields({
    specifier: normalizeOptionalString(configuredState.specifier),
    exportName: normalizeOptionalString(configuredState.exportName),
    env: isRecord(configuredState.env)
      ? optionalManifestFields({
          allOf: normalizeOptionalTrimmedStringList(configuredState.env.allOf),
          anyOf: normalizeOptionalTrimmedStringList(configuredState.env.anyOf),
        })
      : undefined,
  });
}

function normalizePackageChannelPersistedAuthState(
  persistedAuthState: unknown,
): PluginPackageChannel["persistedAuthState"] | undefined {
  if (!isRecord(persistedAuthState)) {
    return undefined;
  }
  const specifier = normalizeOptionalString(persistedAuthState.specifier);
  const exportName = normalizeOptionalString(persistedAuthState.exportName);
  const exportNameAsync = normalizeOptionalString(persistedAuthState.exportNameAsync);
  return specifier || exportName || exportNameAsync
    ? omitUndefinedFields({
        specifier,
        exportName,
        exportNameAsync,
        backingStore:
          persistedAuthState.backingStore === "plugin-state"
            ? ("plugin-state" as const)
            : undefined,
      })
    : undefined;
}

function normalizePackageChannelDoctorCapabilities(
  doctorCapabilities: unknown,
): PluginPackageChannel["doctorCapabilities"] | undefined {
  if (!isRecord(doctorCapabilities)) {
    return undefined;
  }
  const normalized: NonNullable<PluginPackageChannel["doctorCapabilities"]> = {};
  const { dmAllowFromMode, groupModel } = doctorCapabilities;
  if (
    dmAllowFromMode === "topOnly" ||
    dmAllowFromMode === "topOrNested" ||
    dmAllowFromMode === "nestedOnly"
  ) {
    normalized.dmAllowFromMode = dmAllowFromMode;
  }
  if (groupModel === "sender" || groupModel === "route" || groupModel === "hybrid") {
    normalized.groupModel = groupModel;
  }
  for (const key of [
    "openDmRequiresAllowFromWildcard",
    "groupAllowFromFallbackToAllowFrom",
    "warnOnEmptyGroupSenderAllowlist",
  ] as const) {
    if (typeof doctorCapabilities[key] === "boolean") {
      normalized[key] = doctorCapabilities[key];
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizePackageChannelCliOptions(
  cliAddOptions: unknown,
): PluginPackageChannel["cliAddOptions"] | undefined {
  return normalizeManifestObjectList<PluginPackageChannelCliOption>(cliAddOptions, (option) => {
    const flags = normalizeOptionalString(option.flags);
    const description = normalizeOptionalString(option.description);
    if (!flags || !description) {
      return undefined;
    }
    const valueType =
      option.valueType === "int" || option.valueType === "list" ? option.valueType : undefined;
    return omitUndefinedFields<PluginPackageChannelCliOption>({
      flags,
      description,
      defaultValue:
        typeof option.defaultValue === "boolean" || typeof option.defaultValue === "string"
          ? option.defaultValue
          : undefined,
      valueType,
    });
  });
}

function normalizePackageChannelSetup(setup: unknown): PluginPackageChannel["setup"] | undefined {
  if (!isRecord(setup) || !Array.isArray(setup.fields)) {
    return undefined;
  }
  const fields: ChannelSetupFieldMetadata[] = [];
  for (const value of setup.fields) {
    if (!isRecord(value) || !isRecord(value.cli)) {
      continue;
    }
    const key = normalizeOptionalString(value.key);
    const kind = normalizeOptionalString(value.kind);
    const flags = normalizeOptionalString(value.cli.flags);
    const negatedFlags = normalizeOptionalString(value.cli.negatedFlags);
    const description = normalizeOptionalString(value.cli.description);
    if (
      !key ||
      !flags ||
      !description ||
      !kind ||
      (kind !== "string" &&
        kind !== "boolean" &&
        kind !== "integer" &&
        kind !== "string-list" &&
        kind !== "choice")
    ) {
      continue;
    }
    try {
      if (
        resolveChannelSetupFieldCliAttributeName(flags) !== key ||
        (negatedFlags && resolveChannelSetupFieldCliAttributeName(negatedFlags) !== key)
      ) {
        continue;
      }
    } catch {
      continue;
    }
    const defaultValue =
      typeof value.cli.defaultValue === "boolean" || typeof value.cli.defaultValue === "string"
        ? value.cli.defaultValue
        : undefined;
    const cli = {
      flags,
      ...(negatedFlags ? { negatedFlags } : {}),
      description,
      ...(defaultValue !== undefined ? { defaultValue } : {}),
    };
    if (kind === "choice") {
      const choices = normalizeOptionalTrimmedStringList(value.choices);
      if (!choices?.length) {
        continue;
      }
      fields.push({ key, kind, choices, cli });
      continue;
    }
    if (kind === "string" || kind === "string-list") {
      fields.push({
        key,
        kind,
        ...(value.sensitive === true ? { sensitive: true } : {}),
        cli,
      });
      continue;
    }
    if (kind === "boolean") {
      const envVars = normalizeOptionalTrimmedStringList(value.envVars);
      const envVarMode =
        value.envVarMode === "any" || value.envVarMode === "all" ? value.envVarMode : undefined;
      fields.push({
        key,
        kind,
        ...(envVars?.length ? { envVars } : {}),
        ...(envVars?.length && envVarMode ? { envVarMode } : {}),
        cli,
      });
      continue;
    }
    fields.push({ key, kind, cli });
  }
  return { fields };
}

const PACKAGE_CHANNEL_NORMALIZERS = [
  ["exposure", normalizePackageChannelExposure],
  ["commands", normalizeManifestChannelCommandDefaults],
  ["configuredState", normalizePackageChannelConfiguredState],
  ["persistedAuthState", normalizePackageChannelPersistedAuthState],
  ["doctorCapabilities", normalizePackageChannelDoctorCapabilities],
  ["setup", normalizePackageChannelSetup],
  ["cliAddOptions", normalizePackageChannelCliOptions],
] as const;

function normalizePersistedPackageChannel(value: unknown): PluginPackageChannel | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const id = normalizeOptionalString(value.id);
  if (!id) {
    return undefined;
  }
  const channel: PluginPackageChannel = { id };
  for (const key of [
    "label",
    "selectionLabel",
    "detailLabel",
    "docsPath",
    "docsLabel",
    "blurb",
    "systemImage",
  ] as const) {
    const normalized = normalizeOptionalString(value[key]);
    if (normalized) {
      channel[key] = normalized;
    }
  }
  const selectionDocsPrefix = readStringValue(value.selectionDocsPrefix);
  if (selectionDocsPrefix !== undefined) {
    channel.selectionDocsPrefix = selectionDocsPrefix;
  }
  if (typeof value.order === "number" && Number.isFinite(value.order)) {
    channel.order = value.order;
  }
  for (const key of ["aliases", "preferOver", "selectionExtras"] as const) {
    const normalized = normalizeOptionalTrimmedStringList(value[key]);
    if (normalized?.length) {
      channel[key] = normalized;
    }
  }
  if (Array.isArray(value.approvalFlags) && value.approvalFlags.includes("native")) {
    channel.approvalFlags = ["native"];
  }
  for (const key of [
    "selectionDocsOmitLabel",
    "markdownCapable",
    "quickstartAllowFrom",
    "forceAccountBinding",
    "preferSessionLookupForAnnounceTarget",
  ] as const) {
    if (typeof value[key] === "boolean") {
      channel[key] = value[key];
    }
  }
  for (const [key, normalize] of PACKAGE_CHANNEL_NORMALIZERS) {
    const normalized = normalize(value[key]);
    if (normalized) {
      Object.assign(channel, { [key]: normalized });
    }
  }
  return channel;
}

function normalizePreparedManifestRecord(record: PluginManifestRecord): PluginManifestRecord {
  if (!record.packageManifest?.channel && !record.packageChannel) {
    return record;
  }
  const packageChannel = normalizePersistedPackageChannel(
    record.packageManifest?.channel ?? record.packageChannel,
  );
  const { channel: _ignoredChannel, ...packageManifest } = record.packageManifest ?? {};
  return {
    ...record,
    packageChannel,
    ...(record.packageManifest
      ? {
          packageManifest: {
            ...packageManifest,
            ...(packageChannel ? { channel: packageChannel } : {}),
          },
        }
      : {}),
    ...(!packageChannel && record.channelCatalogMeta ? { channelCatalogMeta: undefined } : {}),
  };
}

function resolveInstalledPackageMetadata(
  record: InstalledPluginIndexRecord,
  env: NodeJS.ProcessEnv,
): InstalledPackageMetadata {
  const recordPackageChannel = normalizePersistedPackageChannel(record.packageChannel);
  const fallbackPackageManifest = recordPackageChannel
    ? { channel: recordPackageChannel }
    : undefined;
  // Discovery normalizes absent package metadata to empty dependency maps.
  const fallback = {
    packageDependencies: {},
    packageOptionalDependencies: {},
    ...(fallbackPackageManifest ? { packageManifest: fallbackPackageManifest } : {}),
  };
  if (!record.packageJson?.path) {
    return fallback;
  }
  const rootDir = resolveInstalledPluginRootDir(record);
  const file = readPluginCacheFile({
    rootDir,
    relativePath: record.packageJson.path,
    rejectHardlinks: shouldRejectHardlinkedPluginFiles({ origin: record.origin, rootDir, env }),
  });
  const parsed = file.ok ? parsePluginCacheJson(file) : undefined;
  if (!parsed?.ok || !isRecord(parsed.value)) {
    return fallback;
  }
  const packageJson = parsed.value;
  const packageDescription = normalizeOptionalString(packageJson.description);
  const packageManifest = getPackageManifestMetadata(packageJson);
  const dependencies = normalizePluginDependencySpecs({
    dependencies: packageJson.dependencies,
    optionalDependencies: packageJson.optionalDependencies,
  });
  if (!packageManifest) {
    return {
      ...fallback,
      packageDescription,
      packageDependencies: dependencies.dependencies,
      packageOptionalDependencies: dependencies.optionalDependencies,
    };
  }
  const packageChannel = normalizePersistedPackageChannel(packageManifest.channel);
  const channel =
    recordPackageChannel || packageChannel
      ? { ...recordPackageChannel, ...packageChannel }
      : undefined;
  const { channel: _ignoredChannel, ...packageManifestWithoutChannel } = packageManifest;
  return {
    packageDescription,
    packageManifest: {
      ...packageManifestWithoutChannel,
      ...(channel ? { channel } : {}),
    },
    packageDependencies: dependencies.dependencies,
    packageOptionalDependencies: dependencies.optionalDependencies,
  };
}

function toPluginCandidate(
  record: InstalledPluginIndexRecord,
  env: NodeJS.ProcessEnv,
): PluginCandidate {
  const rootDir = resolveInstalledPluginRootDir(record);
  const packageMetadata = resolveInstalledPackageMetadata(record, env);
  return recordPluginCandidateInstallOwner(
    omitUndefinedFields({
      idHint: record.pluginId,
      effectivePluginId: record.pluginId,
      source: record.source ?? resolveFallbackPluginSource(record),
      setupSource: record.setupSource || undefined,
      rootDir,
      origin: record.origin,
      format: record.format || undefined,
      bundleFormat: record.bundleFormat || undefined,
      packageName: record.packageName || undefined,
      packageVersion: record.packageVersion || undefined,
      packageDescription: packageMetadata.packageDescription || undefined,
      packageManifest: packageMetadata.packageManifest || undefined,
      packageDependencies: packageMetadata.packageDependencies || undefined,
      packageOptionalDependencies: packageMetadata.packageOptionalDependencies || undefined,
      packageDir: rootDir,
    }),
    resolveInstalledPluginIndexInstallOwner(record),
    isInstalledPluginIndexInstallOwnerAmbiguous(record),
  );
}

/** Selects installed owners without projecting unrelated manifest fields. */
export function selectInstalledPluginManifestRecords(
  index: InstalledPluginIndex,
  registry: PluginManifestRegistry,
  pluginIds: ReadonlySet<string> | null,
  includeDisabled?: boolean,
): PluginManifestRecord[] {
  const enabledPluginIds = new Set(
    index.plugins
      .filter((plugin) => includeDisabled || plugin.enabled)
      .map((plugin) => plugin.pluginId),
  );
  return registry.plugins.filter(
    (plugin) => enabledPluginIds.has(plugin.id) && (!pluginIds || pluginIds.has(plugin.id)),
  );
}

/** Prepares transient candidates without loading a registry or Doctor artifact bytes. */
export function prepareInstalledPluginCandidateResolver(params: {
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): (plugin: InstalledPluginIndexRecord) => PluginCandidate {
  const env = params.env ?? process.env;
  // These selections belong to this process, not the persisted installation inventory.
  const sourceRoots = new Set(
    listBundledSourceOverlayDirs({ bundledRoot: resolveBundledPluginsDir(env), env }).map(
      (root) => pluginCacheRealpathSync(root) ?? root,
    ),
  );
  const loadPaths = params.config?.plugins?.load?.paths ?? [];
  const configuredSources = new Set(
    loadPaths.length > 0
      ? discoverConfiguredPluginLoadPaths({
          loadPaths,
          env,
          workspaceDir: params.workspaceDir,
        }).candidates.map(
          (candidate) => pluginCacheRealpathSync(candidate.source) ?? candidate.source,
        )
      : [],
  );
  return (plugin) => {
    const candidate = recordPackEntryAlias(
      toPluginCandidate(plugin, env),
      readPackEntryAlias(plugin),
    );
    // Explicit managed paths carry the requested workspace during discovery;
    // restore that same provenance when hydrating the persisted inventory.
    if (
      candidate.origin === "global" &&
      (resolveInstalledPluginIndexInstallOwner(plugin) ||
        isInstalledPluginIndexInstallOwnerAmbiguous(plugin))
    ) {
      candidate.workspaceDir = normalizeOptionalString(params.workspaceDir);
    }
    if (
      candidate.origin === "bundled" &&
      ((sourceRoots.size > 0 &&
        sourceRoots.has(pluginCacheRealpathSync(candidate.rootDir) ?? candidate.rootDir)) ||
        (configuredSources.size > 0 &&
          configuredSources.has(pluginCacheRealpathSync(candidate.source) ?? candidate.source)))
    ) {
      candidate.sourcePreferred = true;
    }
    return candidate;
  };
}

export function loadPluginManifestRegistryForInstalledIndex(params: {
  registryPath?: string;
  index: InstalledPluginIndex;
  manifestRegistry?: PluginManifestRegistry;
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  pluginIds?: readonly string[];
  includeDisabled?: boolean;
  bundledChannelConfigCollector?: BundledChannelConfigCollector;
}): PluginManifestRegistry {
  return tracePluginLifecyclePhase(
    "manifest registry",
    () => {
      if (params.pluginIds && params.pluginIds.length === 0) {
        return { plugins: [], diagnostics: [] };
      }
      const env = params.env ?? process.env;
      const index = projectInstalledPackIndex(params.index, params.config, env);
      const resolvePackId =
        params.pluginIds?.some((id) => id.includes("/")) &&
        createPackEntryRecordNormalizer(index.plugins);
      const scopedIds = resolvePackId ? params.pluginIds?.map(resolvePackId) : params.pluginIds;
      const pluginIdSet = scopedIds?.length ? new Set(scopedIds) : null;
      const diagnostics = pluginIdSet
        ? index.diagnostics.filter((diagnostic) => {
            const pluginId = diagnostic.pluginId;
            return !pluginId || pluginIdSet.has(resolvePackId ? resolvePackId(pluginId) : pluginId);
          })
        : index.diagnostics;
      if (params.manifestRegistry && !params.bundledChannelConfigCollector) {
        const cache = getInstalledPluginIndexFacts(index)
          ? getPluginCache().metadata.preparedManifests
          : undefined;
        let selections = cache?.get(params.manifestRegistry);
        const key = cache
          ? JSON.stringify([
              resolveInstalledManifestRegistryIndexFingerprint(index),
              pluginIdSet ? [...pluginIdSet].toSorted() : null,
              params.includeDisabled === true,
            ])
          : undefined;
        const cached = key ? selections?.get(key) : undefined;
        if (cached) {
          return cached;
        }
        const prepared = {
          plugins: selectInstalledPluginManifestRecords(
            index,
            params.manifestRegistry,
            pluginIdSet,
            params.includeDisabled,
          ).map(normalizePreparedManifestRecord),
          diagnostics: [...diagnostics],
        };
        if (cache && key) {
          if (!selections) {
            cache.set(params.manifestRegistry, (selections = new Map()));
          }
          selections.set(key, prepared);
          pruneMapToMaxSize(selections, 64);
        }
        return prepared;
      }
      const resolveCandidate = prepareInstalledPluginCandidateResolver({
        config: params.config,
        workspaceDir: params.workspaceDir,
        env,
      });
      const candidates = index.plugins
        .filter((plugin) => params.includeDisabled || plugin.enabled)
        .filter((plugin) => !pluginIdSet || pluginIdSet.has(plugin.pluginId))
        .map(resolveCandidate);
      return loadPluginManifestRegistryCore({
        registryPath: params.registryPath,
        config: params.config,
        workspaceDir: params.workspaceDir,
        env,
        candidates,
        diagnostics: [...diagnostics],
        installRecords: extractPluginInstallRecordsFromInstalledPluginIndex(params.index),
        ...(params.bundledChannelConfigCollector
          ? { bundledChannelConfigCollector: params.bundledChannelConfigCollector }
          : {}),
      });
    },
    {
      includeDisabled: params.includeDisabled === true,
      pluginIdCount: params.pluginIds?.length,
      indexPluginCount: params.index.plugins.length,
    },
  );
}
