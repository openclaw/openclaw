import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { PLUGIN_CAPABILITY_CONSENT_REQUIRED } from "../../packages/gateway-protocol/src/capability-consent-error-details.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { resolveNpmSpecMetadata } from "../infra/install-source-utils.js";
import { isExactSemverVersion, parseRegistryNpmSpec } from "../infra/npm-registry-spec.js";
import {
  comparePackageUpdateVersions,
  isPackageVersionDowngrade,
  readInstalledPackageManifest,
  readInstalledPackageVersion,
} from "../infra/package-update-utils.js";
import { resolveUserPath } from "../utils.js";
import { resolveCompatibilityHostVersion } from "../version.js";
import { detectBundleManifestFormat, loadBundleManifest } from "./bundle-manifest.js";
import {
  resolveBundledPluginSources,
  resolveSourceCheckoutBundledPluginIds,
} from "./bundled-sources.js";
import { capturePluginCapabilityConsentHandlerErrors } from "./capability-consent.js";
import { buildClawHubPluginInstallRecordFields } from "./clawhub-install-records.js";
import { normalizePluginsConfig, resolveEffectiveEnableState } from "./config-state.js";
import { formatSourceBundledPluginNotice } from "./dev-source-root.js";
import {
  isUnavailablePluginSource,
  NpmChannelResolutionError,
  resolveNpmInstallSpecsForUpdateChannel,
} from "./install-channel-specs.js";
import { resolveDefaultPluginExtensionsDir, resolvePluginInstallDir } from "./install-paths.js";
import {
  copyPluginInstallTransactionRequest,
  retainPluginInstallTransaction,
  withPluginInstallTransactions,
} from "./install-transaction.js";
import { PLUGIN_INSTALL_ERROR_CODE } from "./install-types.js";
import type { installPluginFromNpmSpec } from "./install.js";
import { buildNpmResolutionInstallFields, artifactKey, recordPluginInstall } from "./installs.js";
import { resolveRetainedManagedNpmInstallPackageInfo } from "./managed-npm-retention.js";
import { ManagedPluginLifecycleError } from "./management-lifecycle-error.js";
import { loadPluginManifest } from "./manifest.js";
import type { PackageManifest } from "./manifest.js";
import {
  resolveTrustedSourceLinkedOfficialClawHubInstall as resolveOfficialClawHubInstall,
  resolveTrustedSourceLinkedOfficialNpmInstall as resolveOfficialNpmInstall,
} from "./official-external-install-records.js";
import { formatOfflinePluginUpdateHint } from "./offline-plugin-update-hint.js";
import { withPluginLifecycleLeaseAsync } from "./plugin-lifecycle-lease.js";
import {
  auditDeclaredOpenClawHostDependency,
  repairInstalledOpenClawHostLinks,
} from "./plugin-peer-link.js";
import {
  buildManagedPluginDependencyStatus,
  normalizePluginDependencySpecs,
} from "./status-dependencies-core.js";
import {
  buildClawHubTrustSkippedOutcome,
  buildDryRunPluginUpdateOutcome,
  buildPluginUpdateVersionOutcome,
  formatClawHubInstallFailure,
  formatNpmInstallFailure,
  resolveClawHubTrustSkipCode,
  runPluginUpdateAttempt,
  type ClawHubPluginUpdateSuccess,
  type GitPluginUpdateSuccess,
  type MarketplacePluginUpdateSuccess,
  type NpmPluginUpdateSuccess,
} from "./update-attempt.js";
import { preparePluginUpdateCapabilityConsent } from "./update-capability-consent.js";
import { migratePluginConfigId, resolveRecordedExtensionsDir } from "./update-config.js";
import {
  reconcileDuplicateNpmPluginAliases,
  stageDuplicateNpmPluginAlias,
} from "./update-duplicate-aliases.js";
import { prepareNpmPluginUpdateMetadata } from "./update-npm-metadata.js";
import { canRetainInstalledNpmPayload } from "./update-retention.js";
import {
  createStablePluginUpdateVersionPolicy,
  expectedIntegrityForNpmUpdate,
  isPluginInstallRecordUpdateSource,
  resolveClawHubNpmUpdateFallback,
  resolveClawHubUpdateSpecs,
  resolveNpmUpdateTarget,
  shouldSkipUnchangedNpmInstall,
  type PluginUpdateOutcome,
  type PluginUpdateSummary,
  type UpdateInstalledPluginsParams,
} from "./update-source.js";
import { finalizePluginUpdateSummary } from "./update-summary.js";
import {
  resolveRecordedClawHubPackage,
  runPluginUpdateWithClawHubLease,
} from "./update-template-lifecycle.js";
import { reconcileRetainedSpec, reconcileUnchangedUpdate } from "./update-unchanged.js";

export async function updateNpmInstalledPlugins(
  params: UpdateInstalledPluginsParams,
): Promise<PluginUpdateSummary> {
  if (params.dryRun) {
    return await runInstalledPluginUpdate(params);
  }
  return await withPluginLifecycleLeaseAsync({}, (lease) =>
    withPluginInstallTransactions(params, lease, runInstalledPluginUpdate),
  );
}

async function runInstalledPluginUpdate(
  params: UpdateInstalledPluginsParams,
  assertCurrent?: () => void,
): Promise<PluginUpdateSummary> {
  const logger = params.logger ?? {};
  const retainOnUnavailable = params.retainOnUnavailable === true;
  const consentCallbacks = capturePluginCapabilityConsentHandlerErrors(params.onCapabilityConsent);
  const installs = params.config.plugins?.installs ?? {};
  const targets = new Set(params.pluginIds?.length ? params.pluginIds : Object.keys(installs));
  const normalizedPluginConfig = params.skipDisabledPlugins
    ? normalizePluginsConfig(params.config.plugins)
    : undefined;
  const bundled = targets.size > 0 ? resolveBundledPluginSources({}) : undefined;
  const sourceBundledIds = bundled
    ? resolveSourceCheckoutBundledPluginIds({
        config: params.config,
        installRecords: installs,
        bundledSources: bundled,
      })
    : undefined;
  const outcomes: PluginUpdateOutcome[] = [];
  const installOwnerMigrations: Record<string, string> = {};
  let next = params.config;
  let changed = false;
  let ranNpmInstaller = false;
  const recordSkippedOutcome = (pluginId: string, message: string) => {
    outcomes.push({ pluginId, status: "skipped", message });
  };

  const recordFailure = (pluginId: string, message: string, code?: string) => {
    outcomes.push({
      pluginId,
      status: "error",
      code,
      message,
    });
  };

  const duplicateAliases = new Map<string, string>();
  const completedCanonicalUpdates = new Set<string>();

  for (const pluginId of targets) {
    if (params.signal?.aborted) {
      break;
    }
    if (params.skipIds?.has(pluginId)) {
      recordSkippedOutcome(pluginId, `Skipping "${pluginId}" (already updated).`);
      continue;
    }

    const record = Object.hasOwn(installs, pluginId) ? installs[pluginId] : undefined;
    if (!record) {
      recordSkippedOutcome(pluginId, `No install record for "${pluginId}".`);
      continue;
    }

    if (sourceBundledIds?.has(pluginId)) {
      const message = formatSourceBundledPluginNotice(pluginId);
      outcomes.push({ pluginId, status: "unchanged", code: "source-bundled-plugin", message });
      logger.warn?.(message);
      continue;
    }

    const trustedOfficialNpmInstall = resolveOfficialNpmInstall({ pluginId, record });
    const replacementPluginId = trustedOfficialNpmInstall?.replacementPluginId;
    if (
      stageDuplicateNpmPluginAlias({
        pluginId,
        replacementPluginId,
        installs,
        aliases: duplicateAliases,
        targets,
        skipIds: params.skipIds,
        outcomes,
      })
    ) {
      continue;
    }
    const trustedOfficialNpmSpec = trustedOfficialNpmInstall?.npmSpec;
    const trustedOfficialClawHubInstall = resolveOfficialClawHubInstall({ pluginId, record });
    const recordClawHubPackage = resolveRecordedClawHubPackage(record);
    const officialNpmSpec = params.syncOfficialPluginInstalls ? trustedOfficialNpmSpec : undefined;
    const officialClawHubSpec = params.syncOfficialPluginInstalls
      ? trustedOfficialClawHubInstall?.clawhubSpec
      : undefined;
    const updateChannel =
      params.updateChannel ??
      (trustedOfficialNpmSpec || trustedOfficialClawHubInstall
        ? params.officialPluginUpdateChannel
        : undefined);
    const { specOverride: npmSpecOverride, target: npmTarget } = resolveNpmUpdateTarget({
      ...params,
      record,
      trustedOfficialInstall: trustedOfficialNpmInstall,
      specOverride: params.specOverrides?.[pluginId],
      installSpecOverride: params.npmInstallSpecOverrides?.[pluginId],
      updateChannel,
      versionBoundToCore: params.versionBoundPluginIds?.has(pluginId),
    });
    if (normalizedPluginConfig) {
      const enableState = resolveEffectiveEnableState({
        id: pluginId,
        origin: "global",
        config: normalizedPluginConfig,
        rootConfig: params.config,
      });
      if (!enableState.enabled && !officialNpmSpec && !officialClawHubSpec) {
        const reason = enableState.reason ?? "disabled by plugin config";
        recordSkippedOutcome(pluginId, `Skipping "${pluginId}" (${reason}).`);
        continue;
      }
    }

    const local = record.source === "path" || record.source === "archive";
    if (
      !isPluginInstallRecordUpdateSource(record) &&
      !(local && params.explicitLocalUpdate && params.pluginIds?.includes(pluginId))
    ) {
      recordSkippedOutcome(pluginId, `Skipping "${pluginId}" (source: ${record.source}).`);
      continue;
    }

    let npmSpecs: Awaited<ReturnType<typeof resolveNpmInstallSpecsForUpdateChannel>> | undefined;
    let npmResolutionError: NpmChannelResolutionError | undefined;
    try {
      npmSpecs =
        record.source === "npm" && npmTarget
          ? await resolveNpmInstallSpecsForUpdateChannel(npmTarget)
          : undefined;
    } catch (error) {
      if (!(error instanceof NpmChannelResolutionError)) {
        throw error;
      }
      if (!retainOnUnavailable) {
        outcomes.push({ pluginId, status: "error", code: error.code, message: error.message });
        continue;
      }
      npmResolutionError = error;
    }
    const clawhubSpecs =
      record.source === "clawhub"
        ? await resolveClawHubUpdateSpecs({
            record,
            timeoutMs: params.timeoutMs,
            officialSpec: trustedOfficialClawHubInstall?.clawhubSpec,
            officialSpecOverride: officialClawHubSpec,
            updateChannel,
            officialPackageName: trustedOfficialClawHubInstall ? recordClawHubPackage : undefined,
            coreVersion: params.coreVersion,
            versionBoundToCore: params.versionBoundPluginIds?.has(pluginId),
          })
        : undefined;
    const effectiveSpec =
      record.source === "npm"
        ? (npmSpecs?.installSpec ?? npmTarget?.spec)
        : record.source === "clawhub"
          ? clawhubSpecs?.installSpec
          : record.spec;
    const officialNpmFallback = resolveClawHubNpmUpdateFallback(
      trustedOfficialClawHubInstall,
      clawhubSpecs,
    );
    let npmMetadata: Parameters<typeof installPluginFromNpmSpec>[0]["npmMetadata"] =
      npmSpecs?.npmResolution && effectiveSpec
        ? { spec: effectiveSpec, metadata: npmSpecs.npmResolution }
        : undefined;
    const catalogExpectedIntegrity =
      trustedOfficialNpmInstall && effectiveSpec === trustedOfficialNpmInstall.npmSpec
        ? trustedOfficialNpmInstall.expectedIntegrity?.trim()
        : undefined;
    const recordSpec =
      record.source === "npm"
        ? npmSpecs?.recordSpec
        : record.source === "clawhub"
          ? clawhubSpecs?.recordSpec
          : record.spec;
    const minimumStableVersion =
      npmSpecs?.minimumStableVersion ?? clawhubSpecs?.minimumStableVersion;
    if (minimumStableVersion && record.spec !== recordSpec) {
      logger.warn?.(
        `Plugin "${pluginId}" follows stable: replacing saved selector ${record.spec} with ${recordSpec} after a successful update.`,
      );
    }
    const trustedSourceLinkedOfficialInstall = Boolean(
      npmTarget?.officialPackageName &&
      parseRegistryNpmSpec(effectiveSpec ?? "")?.name === npmTarget.officialPackageName,
    );
    let expectedIntegrity =
      catalogExpectedIntegrity ??
      expectedIntegrityForNpmUpdate({
        effectiveSpec,
        record,
        trustedSourceLinkedOfficialInstall,
      });
    if ((record.source === "npm" || record.source === "git") && !effectiveSpec) {
      recordSkippedOutcome(pluginId, `Skipping "${pluginId}" (missing ${record.source} spec).`);
      continue;
    }

    if (record.source === "clawhub" && !recordClawHubPackage && !officialClawHubSpec) {
      recordSkippedOutcome(pluginId, `Skipping "${pluginId}" (missing ClawHub package metadata).`);
      continue;
    }

    if (record.source === "clawhub" || record.source === "marketplace") {
      const bundledSource = bundled?.get(pluginId);
      if (
        bundledSource?.version &&
        record.version &&
        comparePackageUpdateVersions(bundledSource.version, record.version) > 0
      ) {
        logger.warn?.(
          `Skipping "${pluginId}" update: bundled version ${bundledSource.version} is newer than the installed ${record.source} version ${record.version}. ` +
            `Uninstall the ${record.source} plugin to use the bundled version, or pin a newer version explicitly.`,
        );
        recordSkippedOutcome(
          pluginId,
          `Skipping "${pluginId}": bundled version ${bundledSource.version} is newer than ${record.source} version ${record.version}.`,
        );
        continue;
      }
    }

    if (
      record.source === "marketplace" &&
      (!record.marketplaceSource || !record.marketplacePlugin)
    ) {
      recordSkippedOutcome(
        pluginId,
        `Skipping "${pluginId}" (missing marketplace source metadata).`,
      );
      continue;
    }

    let installPath: string;
    try {
      installPath = resolveUserPath(
        record.installPath?.trim() || resolvePluginInstallDir(pluginId),
      );
    } catch (err) {
      recordFailure(pluginId, `Invalid install path for "${pluginId}": ${String(err)}`);
      continue;
    }
    let currentVersion: string | undefined;
    let installedManifest: PackageManifest | undefined;
    try {
      installedManifest = readInstalledPackageManifest(installPath) as PackageManifest | undefined;
      currentVersion =
        typeof installedManifest?.version === "string" ? installedManifest.version : undefined;
      if (
        !currentVersion &&
        record.source === "clawhub" &&
        record.clawhubFamily === "bundle-plugin"
      ) {
        const bundleFormat = detectBundleManifestFormat(installPath);
        const bundle = bundleFormat && loadBundleManifest({ rootDir: installPath, bundleFormat });
        if (bundle?.ok && bundle.manifest.id === pluginId) {
          currentVersion = bundle.manifest.version;
        }
      }
    } catch (err) {
      recordFailure(
        pluginId,
        `Failed to inspect installed package for ${pluginId}: ${String(err)}`,
      );
      continue;
    }
    if (!params.dryRun && record.source === "npm" && currentVersion) {
      const repaired = await repairInstalledOpenClawHostLinks({
        managedNpmRoots: [],
        installRecords: { [pluginId]: record },
        extensionsDir: resolveDefaultPluginExtensionsDir(),
        logger,
        beforePersistentApply: assertCurrent,
        beforePersistentEffect: params.beforePersistentEffect,
      });
      changed = repaired.registeredRepaired > 0 || changed;
    }
    const recordSourceFailure = async (
      message: string,
      code?: string,
      source: "npm" | "clawhub" = "npm",
    ): Promise<void> => {
      if (minimumStableVersion) {
        logger.warn?.(
          `Keeping "${pluginId}" at ${currentVersion ?? record.version ?? "its installed version"}: no compatible stable update was installed. ${message}`,
        );
      }
      let installedPayloadRunnable = false;
      if (
        retainOnUnavailable &&
        (code === PLUGIN_INSTALL_ERROR_CODE.NPM_METADATA_FAILURE ||
          isUnavailablePluginSource(source, { ok: false, code })) &&
        !params.dryRun &&
        currentVersion
      ) {
        installedPayloadRunnable = await canRetainInstalledNpmPayload({
          currentHostVersion: params.coreVersion ?? resolveCompatibilityHostVersion(),
          pluginId,
          installPath,
          manifest: installedManifest,
        });
      }
      if (retainOnUnavailable && installedPayloadRunnable) {
        const retainedMessage =
          `Retained "${pluginId}" at ${currentVersion}: target ${effectiveSpec}` +
          `${params.coreVersion ? ` for OpenClaw ${params.coreVersion}` : ""} is unavailable. ${message} ` +
          `After the target is published or registry access recovers: ${formatOfflinePluginUpdateHint([pluginId])}`;
        logger.warn?.(retainedMessage);
        outcomes.push({
          pluginId,
          status: "unchanged",
          code: "plugin-target-unavailable",
          currentVersion,
          message: retainedMessage,
        });
        return;
      }
      recordFailure(pluginId, message, code);
    };
    if (npmResolutionError) {
      await recordSourceFailure(npmResolutionError.message, npmResolutionError.code);
      continue;
    }
    const extensionsDir = resolveRecordedExtensionsDir({
      pluginId,
      installPath,
    });
    if (local) {
      const source = record.sourcePath;
      if (
        !source ||
        !path.isAbsolute(source) ||
        !record.installPath ||
        !extensionsDir ||
        record.integrity ||
        record.spec ||
        params.specOverrides?.[pluginId]
      ) {
        recordSkippedOutcome(
          pluginId,
          `Review the recorded source and pins for "${pluginId}" before replacing it.`,
        );
        continue;
      }
      try {
        const manifest = loadPluginManifest(installPath);
        const stat = await lstat(source);
        if (
          !(await lstat(installPath)).isDirectory() ||
          !manifest.ok ||
          manifest.manifest.id !== pluginId ||
          !currentVersion ||
          (record.version && record.version !== currentVersion) ||
          (record.source === "path" ? !stat.isDirectory() : !stat.isFile()) ||
          (await realpath(source)) === (await realpath(installPath))
        ) {
          recordSkippedOutcome(
            pluginId,
            `Expected an existing managed copy of "${pluginId}" and its original ${record.source} source. Review the installation.`,
          );
          continue;
        }
      } catch (err) {
        recordFailure(pluginId, `Cannot verify the local update for "${pluginId}": ${String(err)}`);
        continue;
      }
    }
    const stableVersion = createStablePluginUpdateVersionPolicy({
      requireNewer: local,
      pluginId,
      currentVersion: currentVersion ?? record.version,
      minimumStableVersion,
      logger,
    });

    if (
      !params.dryRun &&
      record.source === "npm" &&
      (currentVersion || (params.syncOfficialPluginInstalls && trustedSourceLinkedOfficialInstall))
    ) {
      const metadataResult = npmSpecs?.npmResolution
        ? { ok: true as const, metadata: npmSpecs.npmResolution }
        : await resolveNpmSpecMetadata({
            spec: effectiveSpec!,
            timeoutMs: params.timeoutMs,
          });
      if (metadataResult.ok) {
        const prepared = await prepareNpmPluginUpdateMetadata({
          spec: effectiveSpec!,
          metadata: metadataResult.metadata,
          record,
          trustedSourceLinkedOfficialInstall,
          catalogExpectedIntegrity,
          timeoutMs: params.timeoutMs,
        });
        npmMetadata = prepared.npmMetadata;
        expectedIntegrity = prepared.expectedIntegrity;
        if (
          currentVersion &&
          prepared.unchangedEligible &&
          !stableVersion.error(metadataResult.metadata.version) &&
          !(await auditDeclaredOpenClawHostDependency({
            packageDir: installPath,
            packageName: pluginId,
          })) &&
          shouldSkipUnchangedNpmInstall({
            currentVersion,
            record,
            metadata: metadataResult.metadata,
          }) &&
          buildManagedPluginDependencyStatus({
            rootDir: installPath,
            dependencyRootDir:
              resolveRetainedManagedNpmInstallPackageInfo(installPath)?.projectRoot ?? installPath,
            ...normalizePluginDependencySpecs(installedManifest ?? {}),
          }).requiredInstalled
        ) {
          const unchanged = await reconcileUnchangedUpdate({
            config: next,
            pluginId,
            record,
            currentVersion,
            recordSpec,
            resolution: metadataResult.metadata,
            updateChannel,
            timeoutMs: params.timeoutMs,
            hasSpecOverride: Boolean(npmSpecOverride),
            syncOfficialInstall: Boolean(
              params.syncOfficialPluginInstalls && trustedSourceLinkedOfficialInstall,
            ),
          });
          next = unchanged.config;
          changed ||= unchanged.changed;
          outcomes.push(unchanged.outcome);
          completedCanonicalUpdates.add(pluginId);
          continue;
        }
      } else {
        if (retainOnUnavailable || !parseRegistryNpmSpec(effectiveSpec!)) {
          const code =
            metadataResult.category === "metadata-env"
              ? PLUGIN_INSTALL_ERROR_CODE.NPM_METADATA_FAILURE
              : PLUGIN_INSTALL_ERROR_CODE.NPM_PACKAGE_NOT_FOUND;
          await recordSourceFailure(`Failed to check ${pluginId}: ${metadataResult.error}`, code);
          continue;
        }
        logger.info?.(
          `Could not check ${pluginId} before update; falling back to installer path: ${metadataResult.error}`,
        );
      }
    }

    const canRetainInstalled = currentVersion && !stableVersion.error(currentVersion);
    const capabilityConsent = preparePluginUpdateCapabilityConsent({
      config: params.config,
      pluginId,
      record,
      installPath,
      packagePluginIds: params.packagePluginIds?.[pluginId],
      expectedIntegrity,
      onCapabilityConsent: consentCallbacks.onCapabilityConsent,
      beforePersistentEffect: params.beforePersistentEffect,
    });
    const runAttempt = () =>
      runPluginUpdateAttempt(
        copyPluginInstallTransactionRequest(params, {
          pluginId,
          record,
          config: params.config,
          dryRun: params.dryRun === true,
          effectiveSpec,
          npmMetadata,
          extensionsDir,
          timeoutMs: params.timeoutMs,
          workTimeoutMs: params.workTimeoutMs,
          onInstallPolicyWarning: params.onInstallPolicyWarning,
          onPluginArtifactAccept: capabilityConsent.onPluginArtifactAccept,
          onBeforePluginArtifactCommit: stableVersion.beforeCommit(
            capabilityConsent.onBeforePluginArtifactCommit,
          ),
          expectedIntegrity,
          clawhubFallbackSpec: clawhubSpecs?.fallbackSpec,
          clawhubChannelSelectedTag: clawhubSpecs?.channelSelectedTag,
          retainInstalled: canRetainInstalled ? { record, installPath } : undefined,
          acceptCodePluginUpdate:
            extensionsDir &&
            record.clawhubFamily === "code-plugin" &&
            currentVersion &&
            currentVersion === record.version &&
            isExactSemverVersion(currentVersion)
              ? (version) =>
                  !isPackageVersionDowngrade(currentVersion, version) &&
                  !stableVersion.error(version)
              : undefined,
          officialNpmFallback,
          trustedSourceLinkedOfficialInstall,
          expectedReplacementPluginId: replacementPluginId,
          onNpmInstall: () => {
            ranNpmInstaller = true;
          },
          logger,
          onIntegrityDrift: params.onIntegrityDrift,
        }),
      );
    const attempt = await runPluginUpdateWithClawHubLease({
      pluginId,
      clawhubPackage: recordClawHubPackage,
      dryRun: params.dryRun === true,
      run: runAttempt,
      beforePersistentEffect: assertCurrent,
    });
    consentCallbacks.rethrowCallbackError();
    if (attempt.kind === "exception") {
      const error = attempt.error;
      if (error instanceof ManagedPluginLifecycleError && error.capabilityConsent) {
        outcomes.push({
          pluginId,
          status: "error",
          code: PLUGIN_CAPABILITY_CONSENT_REQUIRED,
          message: error.message,
        });
        continue;
      }
      if (error instanceof ManagedPluginLifecycleError && error.kind === "invalid-request") {
        throw error;
      }
      recordFailure(pluginId, attempt.message);
      continue;
    }

    const { result, activeClawHubInstallSpec, sourceFallbackSuffix, npmFallbackSpec } = attempt;
    if (!result.ok) {
      const trustSkipCode =
        record.source === "clawhub" && resolveClawHubTrustSkipCode({ result, currentVersion });
      if (trustSkipCode) {
        outcomes.push(
          buildClawHubTrustSkippedOutcome({
            pluginId,
            phase: params.dryRun ? "check" : "update",
            error: result.error,
            code: trustSkipCode,
            ...("warning" in result && result.warning ? { warning: result.warning } : {}),
            ...(currentVersion ? { currentVersion } : {}),
          }),
        );
        continue;
      }
      const phase = params.dryRun ? "check" : "update";
      const code = "code" in result ? result.code : undefined;
      const message =
        record.source === "npm" || npmFallbackSpec
          ? formatNpmInstallFailure({
              pluginId,
              spec: officialNpmFallback?.installSpec ?? effectiveSpec!,
              phase,
              result,
            })
          : record.source === "clawhub"
            ? formatClawHubInstallFailure({
                pluginId,
                spec: activeClawHubInstallSpec ?? `clawhub:${record.clawhubPackage!}`,
                phase,
                error: result.error,
              })
            : local
              ? `Failed to ${phase} ${pluginId}: ${result.error} (${record.source}).`
              : record.source === "git"
                ? `Failed to ${phase} ${pluginId}: ${result.error} (git ${effectiveSpec}).`
                : `Failed to ${phase} ${pluginId}: ${result.error} (marketplace plugin ${record.marketplacePlugin} from ${record.marketplaceSource}).`;
      await recordSourceFailure(
        message + sourceFallbackSuffix,
        code,
        record.source === "clawhub" && !npmFallbackSpec ? "clawhub" : "npm",
      );
      continue;
    }
    if (params.dryRun) {
      const stableError = stableVersion.error(result.version);
      if (stableError) {
        logger.warn?.(stableError);
        recordSkippedOutcome(pluginId, stableError);
        continue;
      }
      outcomes.push(
        await buildDryRunPluginUpdateOutcome({
          pluginId,
          record,
          result,
          currentVersion,
          effectiveSpec,
          hasSpecOverride: Boolean(npmSpecOverride),
          updateChannel,
          timeoutMs: params.timeoutMs,
          sourceFallbackSuffix,
          checkNewerExactPinnedClawHubDefaultLine:
            Boolean(trustedOfficialClawHubInstall) && recordSpec === record.spec,
        }),
      );
      completedCanonicalUpdates.add(pluginId);
      continue;
    }

    const nextVersion = result.version ?? (await readInstalledPackageVersion(result.targetDir));
    if (record.source === "clawhub" && "unchanged" in result && result.unchanged) {
      const retainedConfig = reconcileRetainedSpec(next, pluginId, record, recordSpec);
      changed ||= retainedConfig !== next;
      next = retainedConfig;
    } else {
      const resolvedPluginId = result.pluginId;
      changed = retainPluginInstallTransaction(params, result) || changed;
      if (resolvedPluginId !== pluginId) {
        installOwnerMigrations[pluginId] = resolvedPluginId;
        changed = true;
        next = migratePluginConfigId(next, pluginId, resolvedPluginId);
      }

      let installRecord: PluginInstallRecord;
      if (record.source === "npm" || npmFallbackSpec) {
        const npmResult = result as NpmPluginUpdateSuccess;
        installRecord = {
          source: "npm",
          spec: npmFallbackSpec ?? recordSpec,
          ...buildNpmResolutionInstallFields(npmResult.npmResolution),
        };
      } else if (record.source === "clawhub") {
        const clawhubResult = result as ClawHubPluginUpdateSuccess;
        installRecord = {
          ...buildClawHubPluginInstallRecordFields(clawhubResult.clawhub),
          spec: recordSpec ?? record.spec ?? `clawhub:${record.clawhubPackage!}`,
        };
      } else if (local) {
        installRecord = { source: record.source, sourcePath: record.sourcePath };
      } else if (record.source === "git") {
        const gitResult = result as GitPluginUpdateSuccess;
        installRecord = {
          source: "git",
          spec: effectiveSpec ?? record.spec,
          resolvedAt: gitResult.git.resolvedAt,
          gitUrl: gitResult.git.url,
          gitRef: gitResult.git.ref,
          gitCommit: gitResult.git.commit,
        };
      } else {
        const marketplaceResult = result as MarketplacePluginUpdateSuccess;
        installRecord = {
          source: "marketplace",
          marketplaceName: marketplaceResult.marketplaceName ?? record.marketplaceName,
          marketplaceSource: record.marketplaceSource,
          marketplacePlugin: record.marketplacePlugin,
        };
      }
      next = recordPluginInstall(
        next,
        capabilityConsent.acceptInstallRecord({
          pluginId: resolvedPluginId,
          ...installRecord,
          installPath: result.targetDir,
          version: nextVersion,
        }),
      );
      changed ||= artifactKey(record) !== artifactKey(next.plugins?.installs?.[pluginId]);
    }
    completedCanonicalUpdates.add(pluginId);

    outcomes.push(
      await buildPluginUpdateVersionOutcome({
        pluginId,
        record,
        result,
        currentVersion,
        nextVersion,
        sourceFallbackSuffix,
        checkNewerExactPinnedClawHubDefaultLine:
          Boolean(trustedOfficialClawHubInstall) && recordSpec === record.spec,
        updateChannel,
        timeoutMs: params.timeoutMs,
      }),
    );
  }

  const duplicateReconciliation = await reconcileDuplicateNpmPluginAliases({
    config: next,
    aliases: duplicateAliases,
    completedCanonicalUpdates,
    skipIds: params.skipIds,
    dryRun: params.dryRun,
    outcomes,
    installOwnerMigrations,
  });
  next = duplicateReconciliation.config;
  changed ||= duplicateReconciliation.changed;

  return await finalizePluginUpdateSummary({
    config: next,
    changed,
    outcomes,
    ranNpmInstaller,
    logger,
    installOwnerMigrations,
    beforePersistentApply: assertCurrent,
    beforePersistentEffect: params.beforePersistentEffect,
  });
}
