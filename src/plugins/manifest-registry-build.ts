import path from "node:path";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { sanitizeForLog } from "../../packages/terminal-core/src/ansi.js";
import type { OpenClawConfig } from "../config/types.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { dedupeByKey } from "../shared/dedupe-by-key.js";
import { resolveUserPath } from "../utils.js";
import { resolveCompatibilityHostVersion } from "../version.js";
import { loadBundleManifest } from "./bundle-manifest.js";
import { isForeignBundledPluginRoot } from "./bundled-dir.js";
import {
  isPluginCandidateInstallOwnerAmbiguous,
  resolvePluginCandidateInstallOwner,
} from "./candidate-install-owner.js";
import { configuredPackEntryId, normalizePluginsConfigWithResolver } from "./config-policy.js";
import {
  hasExplicitHookPolicyConfig,
  normalizePluginsConfig,
  resolveEffectivePluginActivationState,
  resolveMemorySlotDecision,
  resolveSelectedContextEnginePluginIdFromConfig,
} from "./config-state.js";
import { isBundledPluginInsideDevSourceRoot } from "./dev-source-root.js";
import {
  discoverOpenClawPlugins,
  type PluginCandidate,
  type PluginDiscoveryResult,
} from "./discovery.js";
import { shouldRejectHardlinkedPluginFiles } from "./hardlink-policy.js";
import { resolveInstalledPluginIndexStorePath } from "./installed-plugin-index-store-path.js";
import {
  matchesInstalledPluginRecord,
  resolvePluginTrust,
} from "./installed-plugin-record-match.js";
import { recordPluginManifestInstallOwner } from "./manifest-install-owner.js";
import { buildBundleManifestRecord, buildPluginManifestRecord } from "./manifest-record.js";
import type {
  BundledChannelConfigCollector,
  PluginManifestRecord,
  PluginManifestRegistry,
} from "./manifest-registry.types.js";
import type { PluginDiagnostic } from "./manifest-types.js";
import {
  isCoreReservedPluginId,
  loadPluginManifest,
  PLUGIN_MANIFEST_FILENAME,
  type PluginManifest,
} from "./manifest.js";
import { checkOpenClawPackageCompatibility } from "./package-compat.js";
import {
  pluginCacheExistsSync,
  pluginCacheRealpathSync,
  pluginCacheStatSync,
  readPluginCacheFile,
} from "./plugin-cache-files.js";
import { normalizePluginPolicyId } from "./plugin-policy-id.js";
import { groupPluginRecords, PLUGIN_ORIGIN_PRIORITIES } from "./record-groups.js";

type SeenIdEntry = {
  candidate: PluginCandidate;
  record: PluginManifestRecord;
};

function rejectCaseFoldedIdCollisions(
  records: readonly PluginManifestRecord[],
  diagnostics: PluginDiagnostic[],
): PluginManifestRecord[] {
  const rejected = new Set<PluginManifestRecord>();
  for (const [policyId, matches] of groupPluginRecords(records, (record) =>
    normalizePluginPolicyId(record.id),
  )) {
    const declaredIds = [...new Set(matches.map((record) => record.id))].toSorted();
    if (declaredIds.length < 2) {
      continue;
    }
    const message = `plugin ids ${declaredIds.map((id) => JSON.stringify(id)).join(", ")} collide as normalized id ${JSON.stringify(policyId)}; refusing all colliding plugins`;
    for (const record of matches) {
      rejected.add(record);
      diagnostics.push({
        level: "error",
        pluginId: record.id,
        source: record.source,
        message,
      });
    }
  }
  return records.filter((record) => !rejected.has(record));
}

function pushNonBundledChannelConfigDescriptorDiagnostic(params: {
  record: PluginManifestRecord;
  diagnostics: PluginDiagnostic[];
  normalized?: ReturnType<typeof normalizePluginsConfigWithResolver>;
}): void {
  if (params.record.origin === "bundled" || params.record.format === "bundle") {
    return;
  }
  const policyId = normalizePluginPolicyId(params.record.id);
  const configuredEntry = params.normalized?.entries[policyId];
  if (
    params.normalized?.enabled === false ||
    configuredEntry?.enabled === false ||
    params.normalized?.deny.includes(policyId) ||
    (params.normalized?.allow.length && !params.normalized.allow.includes(policyId))
  ) {
    return;
  }
  const declaredChannels = params.record.channels
    .map((channelId) => channelId.trim())
    .filter((channelId) => channelId.length > 0);
  if (declaredChannels.length === 0) {
    return;
  }
  const channelConfigs = params.record.channelConfigs ?? {};
  const missingChannels = declaredChannels.filter(
    (channelId) => !Object.hasOwn(channelConfigs, channelId),
  );
  if (missingChannels.length === 0) {
    return;
  }
  const safeMissingChannels = missingChannels.map(sanitizeForLog);
  params.diagnostics.push({
    level: "warn",
    pluginId: sanitizeForLog(params.record.id),
    source: sanitizeForLog(params.record.manifestPath),
    message: `channel plugin manifest declares ${safeMissingChannels.join(", ")} without channelConfigs metadata; add openclaw.plugin.json#channelConfigs so config schema and setup surfaces work before runtime loads. Channels without channelConfigs still appear in channel listings, but setup UI may be limited.`,
  });
}

function pushStandaloneFileStartupDiagnostic(params: {
  record: PluginManifestRecord;
  records: readonly PluginManifestRecord[];
  diagnostics: PluginDiagnostic[];
  explicitConfiguredFileSources: ReadonlySet<string>;
  config: OpenClawConfig;
}): void {
  const { record, records, config } = params;
  const { id, kind, origin, activation } = record;
  if (
    origin !== "config" ||
    activation?.onStartup !== undefined ||
    !params.explicitConfiguredFileSources.has(path.resolve(record.source))
  ) {
    return;
  }
  const normalized = normalizePluginsConfig(config.plugins);
  const { slots } = normalized;
  const state = resolveEffectivePluginActivationState({
    id,
    origin,
    config: normalized,
    channelIds: record.channels,
    rootConfig: config,
  });
  if (!state.enabled || !state.explicitlyEnabled) {
    return;
  }
  const entry = normalized.entries[normalizePluginPolicyId(id)];
  const { tools, agentToolResultMiddleware, trustedToolPolicies } = record.contracts ?? {};
  if (
    activation?.onCapabilities?.includes("hook") ||
    hasExplicitHookPolicyConfig(entry) ||
    [tools, agentToolResultMiddleware, trustedToolPolicies].some((ids) => ids?.length) ||
    (entry?.enabled === true && record.channels.length > 0)
  ) {
    return;
  }
  const memory = resolveMemorySlotDecision({ id, kind, slot: slots.memory, selectedId: null });
  if (
    memory.selected ||
    !memory.enabled ||
    resolveSelectedContextEnginePluginIdFromConfig(normalized, slots.contextEngine, records) === id
  ) {
    return;
  }
  const fixHint =
    "Set activation.onStartup to true to request startup with the Gateway, or to false to rely on other triggers. See the activation reference: https://docs.openclaw.ai/plugins/manifest/capabilities#activation-reference";
  params.diagnostics.push({
    level: "warn",
    code: "implicit-startup-lost",
    fixHint,
    pluginId: sanitizeForLog(id),
    source: sanitizeForLog(record.manifestPath),
    message: `Plugin file "${sanitizeForLog(id)}" has a manifest without activation.onStartup, so the Gateway does not start it just because it is enabled, as it does for a plugin file without a manifest. Other triggers can still start it. ${fixHint}`,
  });
}

function dedupePluginDiagnostics(
  diagnostics: PluginDiagnostic[],
  discoveryDiagnostics: ReadonlySet<PluginDiagnostic>,
): PluginDiagnostic[] {
  return dedupeByKey(diagnostics, (diagnostic) =>
    JSON.stringify([
      diagnostic.level,
      diagnostic.pluginId ?? "",
      diagnostic.message,
      diagnostic.level === "error" || discoveryDiagnostics.has(diagnostic)
        ? (diagnostic.source ?? "")
        : "",
    ]),
  );
}

function isStaleForeignBundledPin(params: {
  candidate: PluginCandidate;
  env: NodeJS.ProcessEnv;
}): boolean {
  return (
    isForeignBundledPluginRoot(params.candidate.rootDir, params.env) &&
    !isBundledPluginInsideDevSourceRoot({ rootDir: params.candidate.rootDir, env: params.env })
  );
}

function resolveDuplicatePrecedenceRank(params: {
  candidate: PluginCandidate;
  env: NodeJS.ProcessEnv;
  installRecords: Record<string, PluginInstallRecord>;
}): number {
  if (params.candidate.origin === "config" || params.candidate.configSelected) {
    return 0;
  }
  if (
    params.candidate.origin === "bundled" &&
    isBundledPluginInsideDevSourceRoot({
      rootDir: params.candidate.rootDir,
      env: params.env,
    })
  ) {
    return 1;
  }
  if (
    params.candidate.origin === "global" &&
    !isStaleForeignBundledPin({ candidate: params.candidate, env: params.env }) &&
    matchesInstalledPluginRecord(params)
  ) {
    return 2;
  }
  if (params.candidate.origin === "bundled") {
    return 3;
  }
  if (params.candidate.origin === "workspace") {
    return 4;
  }
  return 5;
}

function isSameGlobalPackageDuplicate(left: PluginCandidate, right: PluginCandidate): boolean {
  if (left.origin !== "global" || right.origin !== "global") {
    return false;
  }
  const leftPackageName = normalizeOptionalString(left.packageName);
  const rightPackageName = normalizeOptionalString(right.packageName);
  if (!leftPackageName || leftPackageName !== rightPackageName) {
    return false;
  }
  const leftPackageVersion = normalizeOptionalString(left.packageVersion);
  const rightPackageVersion = normalizeOptionalString(right.packageVersion);
  return Boolean(
    leftPackageVersion && rightPackageVersion && leftPackageVersion === rightPackageVersion,
  );
}

export type PluginManifestRegistryBuildParams = {
  inspectingPreviousArtifact?: boolean;
  registryPath?: string;
  config?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  candidates?: PluginCandidate[];
  diagnostics?: PluginDiagnostic[];
  getInstallRecords: () => Record<string, PluginInstallRecord>;
  bundledChannelConfigCollector?: BundledChannelConfigCollector;
  discovery?: PluginDiscoveryResult;
};

export function buildPluginManifestRegistry(
  params: PluginManifestRegistryBuildParams,
): PluginManifestRegistry {
  const config = params.config ?? {};
  const normalized = normalizePluginsConfigWithResolver(config.plugins);
  const env = params.env ?? process.env;
  const registryPath = params.registryPath ?? resolveInstalledPluginIndexStorePath({ env });
  const { getInstallRecords } = params;

  const discovery = params.candidates
    ? {
        candidates: params.candidates,
        diagnostics: params.diagnostics ?? [],
      }
    : (params.discovery ??
      discoverOpenClawPlugins({
        workspaceDir: params.workspaceDir,
        extraPaths: normalized.loadPaths,
        env,
        installRecords: getInstallRecords(),
      }));
  const discovered = new Set(discovery.diagnostics);
  const diagnostics: PluginDiagnostic[] = [...discovered];
  const candidates = discovery.candidates.toSorted(
    (left, right) =>
      Number(right.origin === "config" || right.configSelected === true) -
      Number(left.origin === "config" || left.configSelected === true),
  );
  const seenIds = new Map<string, SeenIdEntry>();
  const manifestWarnings = new Map<string, string[]>();
  const reportedExplicitOverrides = new Set<string>();
  const currentHostVersion = resolveCompatibilityHostVersion(env);
  const explicitConfiguredFileSources = new Set(
    normalized.loadPaths
      .map((loadPath) => resolveUserPath(loadPath, env))
      .filter((loadPath) => pluginCacheStatSync(loadPath)?.isFile() === true)
      .map((loadPath) => path.resolve(loadPath)),
  );

  for (const discoveredCandidate of candidates) {
    const selectedId = configuredPackEntryId(discoveredCandidate, normalized);
    const candidate =
      selectedId && selectedId !== discoveredCandidate.effectivePluginId
        ? { ...discoveredCandidate, idHint: selectedId, effectivePluginId: selectedId }
        : discoveredCandidate;
    const rejectHardlinks = shouldRejectHardlinkedPluginFiles({
      origin: candidate.origin,
      rootDir: candidate.rootDir,
      env,
    });
    const isBundleRecord = (candidate.format ?? "openclaw") === "bundle";
    const isManifestlessConfiguredFile =
      candidate.origin === "config" &&
      explicitConfiguredFileSources.has(path.resolve(candidate.source)) &&
      !pluginCacheExistsSync(path.join(candidate.rootDir, PLUGIN_MANIFEST_FILENAME));
    if (isManifestlessConfiguredFile && isCoreReservedPluginId(candidate.idHint)) {
      diagnostics.push({
        level: "error",
        pluginId: candidate.idHint,
        source: candidate.source,
        message: `plugin manifest id "${candidate.idHint}" is reserved by OpenClaw core`,
      });
      continue;
    }
    const manifestRes:
      | ReturnType<typeof loadPluginManifest>
      | ReturnType<typeof loadBundleManifest>
      | { ok: true; manifest: PluginManifest; manifestPath: string } =
      candidate.origin === "bundled" && candidate.bundledManifest && candidate.bundledManifestPath
        ? {
            ok: true,
            manifest: candidate.bundledManifest,
            manifestPath: candidate.bundledManifestPath,
          }
        : isBundleRecord && candidate.bundleFormat
          ? loadBundleManifest({
              rootDir: candidate.rootDir,
              bundleFormat: candidate.bundleFormat,
              rejectHardlinks,
            })
          : isManifestlessConfiguredFile
            ? {
                ok: true,
                manifest: {
                  id: candidate.idHint,
                  configSchema: { type: "object", additionalProperties: false },
                  activation: { onStartup: true },
                },
                manifestPath: candidate.source,
              }
            : loadPluginManifest(candidate.rootDir, rejectHardlinks);
    if (!manifestRes.ok) {
      diagnostics.push({
        level: "error",
        pluginId: candidate.diagnosticIdHint ?? candidate.idHint,
        message: manifestRes.error,
        source: manifestRes.manifestPath,
        ...("diagnosticCode" in manifestRes && manifestRes.diagnosticCode
          ? { code: manifestRes.diagnosticCode }
          : {}),
      });
      continue;
    }
    if ("warnings" in manifestRes && manifestRes.warnings) {
      manifestWarnings.set(manifestRes.manifestPath, manifestRes.warnings);
    }
    const manifest = manifestRes.manifest;
    const effectivePluginId = candidate.effectivePluginId ?? manifest.id;
    if (candidate.origin !== "bundled") {
      const packageManifestSource = path.join(
        candidate.packageDir ?? candidate.rootDir,
        "package.json",
      );
      const allowLegacyBareMinHostVersion =
        candidate.origin === "global" &&
        matchesInstalledPluginRecord({
          candidate,
          env,
          installRecords: getInstallRecords(),
        });
      const compatibility = checkOpenClawPackageCompatibility({
        currentHostVersion,
        packageMetadata: candidate.packageManifest,
        allowLegacyBareSemver: allowLegacyBareMinHostVersion,
      });
      if (
        !compatibility.ok &&
        !(params.inspectingPreviousArtifact && compatibility.kind === "incompatible_plugin_api")
      ) {
        diagnostics.push({
          level:
            compatibility.kind === "invalid" || compatibility.kind === "invalid_plugin_api"
              ? "error"
              : "warn",
          ...(compatibility.kind === "incompatible_plugin_api"
            ? { configDisposition: "preserve" as const }
            : {}),
          pluginId: effectivePluginId,
          source: packageManifestSource,
          message:
            compatibility.kind === "invalid" || compatibility.kind === "invalid_plugin_api"
              ? `plugin manifest invalid | ${compatibility.error}`
              : compatibility.kind === "unknown_host_version"
                ? `plugin requires OpenClaw >=${compatibility.requirement.minimumLabel}, but this host version could not be determined; skipping load`
                : compatibility.kind === "incompatible"
                  ? `plugin requires OpenClaw >=${compatibility.requirement.minimumLabel}, but this host is ${compatibility.currentVersion}; skipping load`
                  : `plugin requires plugin API ${compatibility.range}, but this host is ${currentHostVersion}; skipping load (check "openclaw --version", OPENCLAW_COMPATIBILITY_HOST_VERSION, or run "openclaw doctor")`,
        });
        continue;
      }
    }

    const configSchema = "configSchema" in manifest ? manifest.configSchema : undefined;
    const schemaCacheKey = (() => {
      if (!configSchema || isManifestlessConfiguredFile) {
        return undefined;
      }
      const file = readPluginCacheFile({
        rootDir: candidate.rootDir,
        relativePath: path.relative(candidate.rootDir, manifestRes.manifestPath),
        rejectHardlinks,
        maxBytes: 256 * 1024,
      });
      return file.ok ? `${manifestRes.manifestPath}:${file.hash}` : manifestRes.manifestPath;
    })();

    const nativeManifest = isBundleRecord
      ? loadPluginManifest(candidate.rootDir, rejectHardlinks)
      : undefined;
    const record = isBundleRecord
      ? buildBundleManifestRecord({
          // SAFETY: discovery pairs bundle candidates with the bundle parser above.
          manifest: manifest as Parameters<typeof buildBundleManifestRecord>[0]["manifest"],
          nativeName:
            nativeManifest?.ok && nativeManifest.manifest.id === manifest.id
              ? nativeManifest.manifest.name
              : undefined,
          candidate,
          manifestPath: manifestRes.manifestPath,
          rejectHardlinks,
        })
      : buildPluginManifestRecord({
          // SAFETY: native candidates use the native parser or equivalent manifestless shape above.
          manifest: manifest as PluginManifest,
          candidate,
          manifestPath: manifestRes.manifestPath,
          diagnostics,
          rejectHardlinks,
          schemaCacheKey,
          configSchema,
          trust: resolvePluginTrust({
            registryPath,
            candidate,
            env,
            installRecords: getInstallRecords(),
          }),
          ...(params.bundledChannelConfigCollector
            ? { bundledChannelConfigCollector: params.bundledChannelConfigCollector }
            : {}),
        });
    if (candidate.sourcePreferred || (candidate.origin === "bundled" && candidate.configSelected)) {
      record.sourcePreferred = true;
    }
    recordPluginManifestInstallOwner(
      record,
      resolvePluginCandidateInstallOwner(candidate),
      isPluginCandidateInstallOwnerAmbiguous(candidate),
    );
    const existing = seenIds.get(effectivePluginId);
    if (existing) {
      const samePath = existing.candidate.rootDir === candidate.rootDir;
      const samePlugin = (() => {
        if (samePath) {
          return true;
        }
        const existingReal = pluginCacheRealpathSync(existing.candidate.rootDir);
        const candidateReal = pluginCacheRealpathSync(candidate.rootDir);
        return Boolean(existingReal && candidateReal && existingReal === candidateReal);
      })();
      if (samePlugin) {
        if (record.sourcePreferred || existing.record.sourcePreferred) {
          record.sourcePreferred = true;
          existing.record.sourcePreferred = true;
        }
        if (
          PLUGIN_ORIGIN_PRIORITIES[candidate.origin]?.explicit <
          PLUGIN_ORIGIN_PRIORITIES[existing.candidate.origin]?.explicit
        ) {
          seenIds.set(effectivePluginId, { candidate, record });
        }
        continue;
      }

      const candidateRank = resolveDuplicatePrecedenceRank({
        candidate,
        env,
        installRecords: getInstallRecords(),
      });
      const existingRank = resolveDuplicatePrecedenceRank({
        candidate: existing.candidate,
        env,
        installRecords: getInstallRecords(),
      });
      const candidateWins = candidateRank < existingRank;
      const winnerCandidate = candidateWins ? candidate : existing.candidate;
      const overriddenCandidate = candidateWins ? existing.candidate : candidate;
      if (candidateWins) {
        seenIds.set(effectivePluginId, { candidate, record });
      }
      const existingCandidate = existing.candidate;
      const installRecords = getInstallRecords();
      if (
        (
          [
            [candidate, existingCandidate],
            [existingCandidate, candidate],
          ] as const
        ).some(
          ([installed, bundled]) =>
            matchesInstalledPluginRecord({ candidate: installed, env, installRecords }) &&
            !isStaleForeignBundledPin({ candidate: installed, env }) &&
            bundled.origin === "bundled" &&
            !isBundledPluginInsideDevSourceRoot({ rootDir: bundled.rootDir, env }),
        )
      ) {
        continue;
      }
      if (isSameGlobalPackageDuplicate(candidate, existing.candidate)) {
        continue;
      }
      const staleForeignPin =
        winnerCandidate.origin === "bundled" &&
        isStaleForeignBundledPin({ candidate: overriddenCandidate, env }) &&
        matchesInstalledPluginRecord({
          candidate: overriddenCandidate,
          env,
          installRecords: getInstallRecords(),
        });
      const explicitOverride =
        !staleForeignPin &&
        Math.min(candidateRank, existingRank) === 0 &&
        candidateRank !== existingRank;
      if (explicitOverride) {
        if (reportedExplicitOverrides.has(effectivePluginId)) {
          continue;
        }
        reportedExplicitOverrides.add(effectivePluginId);
      }
      diagnostics.push({
        level: explicitOverride ? "info" : "warn",
        ...(explicitOverride ? { code: "explicit-config-plugin-selection" as const } : {}),
        pluginId: effectivePluginId,
        source: overriddenCandidate.source,
        message: staleForeignPin
          ? `stale plugin install record: "${effectivePluginId}" is pinned to ${overriddenCandidate.rootDir}, which belongs to a different OpenClaw installation. This installation's bundled plugin is being used instead. No uninstall is needed to use the bundled plugin. Uninstalling, even with \`--keep-files\`, removes plugin configuration; re-enabling does not restore it.`
          : explicitOverride
            ? `duplicate plugin id resolved by explicit config-selected plugin; ${overriddenCandidate.origin} plugin will be overridden by config plugin (${winnerCandidate.source})`
            : `duplicate plugin id detected; ${overriddenCandidate.origin} plugin will be overridden by ${winnerCandidate.origin} plugin (${winnerCandidate.source}); ignored plugin source: ${overriddenCandidate.source}`,
      });
      continue;
    }

    seenIds.set(effectivePluginId, { candidate, record });
  }

  const records = [...seenIds.values()].map(({ record }) => record);
  const plugins = rejectCaseFoldedIdCollisions(records, diagnostics);
  for (const record of plugins) {
    for (const warning of manifestWarnings.get(record.manifestPath) ?? []) {
      diagnostics.push({
        level: "warn",
        pluginId: sanitizeForLog(record.id),
        source: sanitizeForLog(record.manifestPath),
        message: sanitizeForLog(warning),
      });
    }
    pushNonBundledChannelConfigDescriptorDiagnostic({ record, diagnostics, normalized });
    pushStandaloneFileStartupDiagnostic({
      record,
      records: plugins,
      diagnostics,
      explicitConfiguredFileSources,
      config,
    });
  }
  return { plugins, diagnostics: dedupePluginDiagnostics(diagnostics, discovered) };
}

export function loadBundledPluginManifestRegistry(
  params: { env?: NodeJS.ProcessEnv; bundledRoot?: string } = {},
): PluginManifestRegistry {
  const env = params.env ?? process.env;
  const installRecords: Record<string, PluginInstallRecord> = {};
  return buildPluginManifestRegistry({
    env,
    getInstallRecords: () => installRecords,
    discovery: discoverOpenClawPlugins({
      env,
      installRecords,
      rootScope: "bundled",
      ...(params.bundledRoot ? { bundledRoot: params.bundledRoot } : {}),
    }),
  });
}
