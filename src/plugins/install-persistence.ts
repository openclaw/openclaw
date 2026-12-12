// Persistence helpers for plugin installs plus related config mutation.
import { randomUUID } from "node:crypto";
import path from "node:path";
import { theme } from "../../packages/terminal-core/src/theme.js";
import { readConfigFileSnapshotForWrite } from "../config/config.js";
import { ConfigMutationConflictError } from "../config/mutation-conflict.js";
import { ensurePluginAllowlisted } from "../config/plugins-allowlist.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { composeConfigWriteAssertions } from "../config/write-authority.js";
import { readDeferredPluginMigrationsAsync } from "../infra/deferred-plugin-migrations.js";
import { realpathViaExistingPrefixSync } from "../infra/path-containment.js";
import { isPathInside } from "../infra/path-guards.js";
import { defaultRuntime, type RuntimeEnv } from "../runtime.js";
import { resolveUserPath, shortenHomePath } from "../utils.js";
import {
  isPluginCandidateInstallOwnerAmbiguous,
  resolvePluginCandidateInstallOwner,
} from "./candidate-install-owner.js";
import { normalizePluginId, normalizePluginsConfig } from "./config-state.js";
import { discoverOpenClawPlugins } from "./discovery.js";
import { enablePluginInConfig, prepareConfigForDisabledInstall } from "./enable.js";
import type { ConfigSnapshotForInstallPersist } from "./install-config-mutation.js";
import {
  commitPluginInstallRecordsWithConfig,
  getRetainedPluginInstallPublication,
} from "./install-record-commit.js";
import { resolveActivePluginInstallRoots } from "./install-root-context.js";
import type { PluginInstallRuntimeDeferral } from "./install-runtime-batch.js";
import type { PluginInstallTransaction } from "./install-transaction.js";
import type { PluginInstallLogger } from "./install-types.js";
import {
  clearLoadInstalledPluginIndexInstallRecordsCache,
  loadInstalledPluginIndexInstallRecords,
  recordPluginInstallInRecords,
  withoutPluginInstallRecords,
} from "./installed-plugin-index-records.js";
import { loadInstalledPluginIndex } from "./installed-plugin-index.js";
import { reconcileNpmPluginLoadPath, type PluginInstallUpdate } from "./installs.js";
import { PluginInstallPersistedError, type PluginLifecycleRuntimeApply } from "./lifecycle.js";
import { refreshManagedPluginMetadata } from "./management-service.js";
import {
  isPluginManifestInstallOwnerAmbiguous,
  resolvePluginManifestInstallOwner,
} from "./manifest-install-owner.js";
import { loadPluginManifestRegistryCore } from "./manifest-registry.js";
import { safeRealpathSync } from "./path-safety.js";
import { createPluginCache, withPluginCache } from "./plugin-cache.js";
import { resolvePluginConfigEnablement } from "./plugin-config-enablement.js";
import { inspectPluginGenerationSourcesAsync } from "./plugin-generation-worker.js";
import {
  withPluginLifecycleLeaseAsync,
  type PluginMetadataLeaseContext,
} from "./plugin-lifecycle-lease.js";
import { tracePluginLifecyclePhaseAsync } from "./plugin-lifecycle-trace.js";
import { loadPluginMetadataSnapshot } from "./plugin-metadata-snapshot.js";
import { collectInstalledPluginSourceSnapshots } from "./plugin-source-snapshot-collection.js";
import { preparePluginInstallSourceSnapshots } from "./plugin-source-snapshot-install.js";
import type { PluginSourceSnapshotDescriptor } from "./plugin-source-snapshot.types.js";
import { refreshPluginRegistryAfterConfigMutation } from "./registry-refresh.js";
import {
  forgetRetiredGitPluginInstall,
  rememberRetiredGitPluginInstall,
} from "./retired-git-installs.js";
import { applySlotSelectionForPlugin } from "./slot-selection.js";
import { withPluginSourceCleanup } from "./source-cleanup.js";
import { buildPluginSnapshotReportAsync } from "./status.js";
import { recordPluginPackageUninstallPlan } from "./uninstall-package-plan.js";
import {
  applyPluginUninstallDirectoryRemoval,
  planPluginUninstall,
  type PluginUninstallDirectoryRemoval,
} from "./uninstall.js";

function removeInstalledPluginFromDenylist(cfg: OpenClawConfig, pluginId: string): OpenClawConfig {
  const deny = cfg.plugins?.deny;
  const policyId = normalizePluginId(pluginId);
  if (!Array.isArray(deny) || !deny.some((id) => normalizePluginId(id) === policyId)) {
    return cfg;
  }
  const nextDeny = deny.filter((id) => normalizePluginId(id) !== policyId);
  const plugins = {
    ...cfg.plugins,
    ...(nextDeny.length > 0 ? { deny: nextDeny } : {}),
  };
  if (nextDeny.length === 0) {
    delete plugins.deny;
  }
  return {
    ...cfg,
    plugins,
  };
}

async function logShadowedNpmInstallWarning(params: {
  config: OpenClawConfig;
  pluginId: string;
  install: Omit<PluginInstallUpdate, "pluginId">;
  warn: (message: string, managementMessage: string) => void;
}): Promise<void> {
  // Warn when a newly installed npm plugin is shadowed by an explicit config source.
  if (params.install.source !== "npm") {
    return;
  }
  const installedSource = params.install.installPath ?? params.install.sourcePath;
  if (!installedSource) {
    return;
  }
  const report = await buildPluginSnapshotReportAsync({
    config: params.config,
    onlyPluginIds: [params.pluginId],
  });
  const active = report.plugins.find((plugin) => plugin.id === params.pluginId);
  if (!active || active.origin !== "config") {
    return;
  }
  const activeSource = resolveUserPath(active.source);
  const installedPath = resolveUserPath(installedSource);
  if (activeSource === installedPath || isPathInside(installedPath, activeSource)) {
    return;
  }

  params.warn(
    [
      `Warning: installed plugin "${params.pluginId}" is not the active source because a config-selected plugin with the same id is currently selected:`,
      `  active config source: ${shortenHomePath(active.source)}`,
      `  installed npm source: ${shortenHomePath(installedSource)}`,
      "Run `openclaw plugins doctor` for repair options.",
    ].join("\n"),
    `Installed plugin "${params.pluginId}" is shadowed by a configured plugin source. Run \`openclaw plugins doctor\`.`,
  );
}

function shouldPreserveReplacedInstallPath(params: {
  removalTarget: string;
  nextInstallPath: string;
}) {
  // Two spellings of one directory (state-dir alias vs real path) must count as overlapping,
  // or replacing a plugin deletes the directory that was just installed.
  const removalTarget = realpathViaExistingPrefixSync(resolveUserPath(params.removalTarget));
  const nextInstallPath = realpathViaExistingPrefixSync(resolveUserPath(params.nextInstallPath));
  if (!removalTarget || !nextInstallPath) {
    return true;
  }
  return (
    isPathInside(removalTarget, nextInstallPath) || isPathInside(nextInstallPath, removalTarget)
  );
}

function resolveReplacedManagedInstallRemoval(params: {
  pluginId: string;
  previousInstall?: PluginInstallRecord;
  nextInstall: Omit<PluginInstallUpdate, "pluginId">;
}): PluginUninstallDirectoryRemoval | null {
  if (!params.previousInstall) {
    return null;
  }
  const previousInstallPath =
    params.previousInstall.installPath ?? params.previousInstall.sourcePath;
  const nextInstallPath = params.nextInstall.installPath ?? params.nextInstall.sourcePath;
  if (!previousInstallPath || !nextInstallPath) {
    return null;
  }
  if (params.previousInstall.source === "npm" && params.nextInstall.source === "npm") {
    // npm plugin updates can leave a running gateway holding imports into the
    // previous dist tree until restart; keep replaced generations available.
    return null;
  }
  if (
    shouldPreserveReplacedInstallPath({
      removalTarget: previousInstallPath,
      nextInstallPath,
    })
  ) {
    return null;
  }
  const plan = planPluginUninstall(
    recordPluginPackageUninstallPlan(
      {
        config: {
          plugins: {
            installs: {
              [params.pluginId]: params.previousInstall,
            },
          },
        } as OpenClawConfig,
        pluginId: params.pluginId,
        deleteFiles: true,
      },
      { runtimePluginIds: [] },
    ),
  );
  if (!plan.ok || !plan.directoryRemoval) {
    return null;
  }
  if (
    shouldPreserveReplacedInstallPath({
      removalTarget: plan.directoryRemoval.target,
      nextInstallPath,
    })
  ) {
    return null;
  }
  return plan.directoryRemoval;
}

type PluginInstallPersistenceParams = {
  snapshot: ConfigSnapshotForInstallPersist;
  env?: NodeJS.ProcessEnv;
  pluginId: string;
  install: Omit<PluginInstallUpdate, "pluginId">;
  enable?: boolean;
  replaceUninstallMarker?: boolean;
  invalidateRuntimeCache?: boolean;
  successMessage?: string;
  warningMessage?: string;
  runtime?: Pick<RuntimeEnv, "log">;
  persistenceLogger?: PluginInstallLogger;
  transaction?: PluginInstallTransaction;
  applyRuntime?: PluginLifecycleRuntimeApply;
  deferRuntime?: PluginInstallRuntimeDeferral;
  beforePersistentApply?: () => void;
  beforePersistentEffect?: () => void | Promise<void>;
};

export async function persistPluginInstall(
  params: PluginInstallPersistenceParams,
): Promise<OpenClawConfig> {
  return await withPluginLifecycleLeaseAsync({ env: params.env }, async (lease) =>
    persistPluginInstallOwned(
      {
        ...params,
        beforePersistentApply: composeConfigWriteAssertions(
          params.beforePersistentApply,
          lease.assertCurrent,
        ),
        beforePersistentEffect: async () => {
          await params.beforePersistentEffect?.();
          await lease.assertOwned();
        },
      },
      lease,
    ),
  );
}

async function persistPluginInstallOwned(
  params: PluginInstallPersistenceParams,
  lease: PluginMetadataLeaseContext,
): Promise<OpenClawConfig> {
  let committed = false;
  let retainPublishedPayload = false;
  let sourceSnapshotCandidates: Omit<PluginSourceSnapshotDescriptor, "installedRevision">[] = [];
  try {
    const installRecords = await tracePluginLifecyclePhaseAsync(
      "install records load",
      () => loadInstalledPluginIndexInstallRecords(),
      { command: "install" },
    );
    // Validate published bytes in a fresh generation while retaining the prior ledger for cleanup.
    return await withPluginCache(createPluginCache(), async () => {
      const runtime = params.runtime ?? defaultRuntime;
      // Terminal diagnostics may contain paths/errors; management receives only producer-authored summaries.
      const warn = (message: string, managementMessage: string): void => {
        params.persistenceLogger?.warn?.(managementMessage);
        runtime.log(theme.warn(message));
      };
      const previousInstall = installRecords[params.pluginId];
      const replacedInstallRemoval = resolveReplacedManagedInstallRemoval({
        pluginId: params.pluginId,
        previousInstall,
        nextInstall: params.install,
      });
      const nextInstallRecords = recordPluginInstallInRecords(installRecords, {
        pluginId: params.pluginId,
        ...params.install,
      });
      let reconciledConfig = reconcileNpmPluginLoadPath({
        config: params.snapshot.config,
        previousInstall,
        nextInstall: params.install,
      });
      const installedDiscovery = discoverOpenClawPlugins({
        extraPaths: reconciledConfig.plugins?.load?.paths,
        installRecords: nextInstallRecords,
      });
      const realpathCache = new Map<string, string>();
      const targetPathKeys = new Set(
        [params.install.installPath, params.install.sourcePath]
          .filter((candidate): candidate is string => Boolean(candidate?.trim()))
          .map((candidate) => {
            const resolved = resolveUserPath(candidate, process.env);
            return safeRealpathSync(resolved, realpathCache) ?? path.resolve(resolved);
          }),
      );
      const installedCandidates = installedDiscovery.candidates.filter((candidate) => {
        if (resolvePluginCandidateInstallOwner(candidate) === params.pluginId) {
          return true;
        }
        const candidatePath = candidate.packageDir ?? candidate.rootDir;
        const resolved = resolveUserPath(candidatePath, process.env);
        const pathKey = safeRealpathSync(resolved, realpathCache) ?? path.resolve(resolved);
        return targetPathKeys.has(pathKey);
      });
      if (installedCandidates.some(isPluginCandidateInstallOwnerAmbiguous)) {
        throw new Error(
          `Plugin package "${params.pluginId}" has ambiguous install ownership. Refresh the plugin registry or reinstall the package before retrying.`,
        );
      }
      const installedRegistry = loadPluginManifestRegistryCore({
        config: reconciledConfig,
        candidates: installedCandidates,
        diagnostics: installedDiscovery.diagnostics,
        installRecords: nextInstallRecords,
      });
      if (installedRegistry.plugins.some(isPluginManifestInstallOwnerAmbiguous)) {
        throw new Error(
          `Plugin package "${params.pluginId}" has ambiguous install ownership. Refresh the plugin registry or reinstall the package before retrying.`,
        );
      }
      const manifests = installedRegistry.plugins.filter(
        (plugin) => resolvePluginManifestInstallOwner(plugin) === params.pluginId,
      );
      if (manifests.length === 0) {
        throw new Error(
          `Plugin package "${params.pluginId}" has no authoritative runtime child list. Refresh the plugin registry, then reinstall the package or run openclaw doctor before retrying.`,
        );
      }
      // Retain ownership with the install record, so uninstall does not need to
      // execute or even read a plugin whose files are missing or broken.
      const contextEngineIdsByPlugin = Object.fromEntries(
        manifests.flatMap((manifest) =>
          manifest.contextEngineIds ? [[manifest.id, [...manifest.contextEngineIds]]] : [],
        ),
      );
      const nextInstallRecord = nextInstallRecords[params.pluginId];
      if (!nextInstallRecord) {
        throw new Error(`Missing install record for "${params.pluginId}".`);
      }
      if (Object.keys(contextEngineIdsByPlugin).length > 0) {
        nextInstallRecord.contextEngineIdsByPlugin = contextEngineIdsByPlugin;
      } else {
        delete nextInstallRecord.contextEngineIdsByPlugin;
      }
      const ownedPluginIds = manifests.map((plugin) => plugin.id).toSorted();
      const prepareMigration = async () => {
        const deferredPluginMigrations = await readDeferredPluginMigrationsAsync();
        await lease.assertOwned();
        params.beforePersistentApply?.();
        const prepared = await readConfigFileSnapshotForWrite({
          deferredPluginMigrations,
        });
        await lease.assertOwned();
        params.beforePersistentApply?.();
        if (
          params.snapshot.baseHash !== undefined &&
          prepared.snapshot.hash !== params.snapshot.baseHash
        ) {
          throw new ConfigMutationConflictError("config changed since last load");
        }
        const { preparePluginUpdateConfigMigration } =
          await import("../commands/doctor/shared/plugin-update-config-migration.js");
        return await preparePluginUpdateConfigMigration({
          config: reconciledConfig,
          snapshot: prepared.snapshot,
          installRecords: nextInstallRecords,
          installOwners: [params.pluginId],
          assertCurrent: () => {
            lease.assertCurrent();
            params.beforePersistentApply?.();
            params.snapshot.writeOptions.assertConfigPathForWrite?.();
          },
        });
      };
      await using migration = previousInstall ? await prepareMigration() : undefined;
      reconciledConfig = migration?.config ?? reconciledConfig;
      const manifestByPluginId = new Map(manifests.map((plugin) => [plugin.id, plugin]));
      const enablementByPluginId = new Map(
        ownedPluginIds.map((pluginId) => [
          pluginId,
          resolvePluginConfigEnablement({
            config: reconciledConfig,
            pluginId,
            manifest: manifestByPluginId.get(pluginId),
          }),
        ]),
      );
      for (const [pluginId, configEnablement] of enablementByPluginId) {
        if (configEnablement.mode === "invalid") {
          throw new Error(
            `Plugin "${pluginId}" has invalid configured settings: ${configEnablement.error}. Fix plugins.entries.${pluginId}.config, then rerun the install.`,
          );
        }
      }

      let next = reconciledConfig;
      const enabledPluginIds: string[] = [];
      const policy = normalizePluginsConfig(reconciledConfig.plugins);
      for (const pluginId of ownedPluginIds) {
        const configEnablement = enablementByPluginId.get(pluginId) ?? { mode: "ready" as const };
        const policyId = normalizePluginId(pluginId);
        const { enabled: policyEnabled, ...settings } = policy.entries[policyId] ?? {};
        if (configEnablement.mode === "missing") {
          next = prepareConfigForDisabledInstall(next, pluginId);
        }
        if (params.enable === false) {
          continue;
        }
        // Append in authored order so env-backed entries retain their write-time alignment.
        if (next.plugins?.allow?.length) {
          next = ensurePluginAllowlisted(next, pluginId);
        }
        next = removeInstalledPluginFromDenylist(next, pluginId);
        // Uninstall leaves only enabled:false and drops the package record. A direct
        // install supersedes that marker, not settings for an existing or denied plugin.
        const replaceMarker =
          params.replaceUninstallMarker &&
          !previousInstall &&
          !policy.deny.includes(policyId) &&
          Object.values(settings).every((value) => value === undefined);
        if (configEnablement.mode !== "ready" || (policyEnabled === false && !replaceMarker)) {
          continue;
        }
        const enabled = enablePluginInConfig(next, pluginId, { updateChannelConfig: false });
        next = enabled.config;
        if (enabled.enabled) {
          enabledPluginIds.push(pluginId);
        }
      }
      // Select from this install's candidate before its record reaches the durable index.
      const slotMetadata = enabledPluginIds.length
        ? loadPluginMetadataSnapshot({
            allowCurrent: false,
            config: next,
            index: loadInstalledPluginIndex({
              config: next,
              candidates: installedCandidates,
              diagnostics: installedDiscovery.diagnostics,
              installRecords: nextInstallRecords,
            }),
          })
        : undefined;
      const ownershipDiscovery = slotMetadata
        ? discoverOpenClawPlugins({
            extraPaths: next.plugins?.load?.paths,
            installRecords: nextInstallRecords,
          })
        : undefined;
      const slotOwnershipRecords =
        slotMetadata && ownershipDiscovery
          ? [
              ...loadPluginManifestRegistryCore({
                config: next,
                candidates: ownershipDiscovery.candidates,
                diagnostics: ownershipDiscovery.diagnostics,
                installRecords: nextInstallRecords,
              }).plugins.filter((plugin) => !slotMetadata.byPluginId.has(plugin.id)),
              ...slotMetadata.plugins,
            ]
          : undefined;
      for (const pluginId of enabledPluginIds) {
        next = await tracePluginLifecyclePhaseAsync(
          "slot selection",
          async () => {
            // Legacy kind inspection executes plugin code; every entry follows an awaited boundary.
            params.beforePersistentApply?.();
            return applySlotSelectionForPlugin(
              next,
              pluginId,
              slotMetadata,
              params.beforePersistentApply,
              (warning) => warn(warning, warning),
              slotOwnershipRecords,
            );
          },
          { command: "install", pluginId },
        );
      }
      // Only direct installs supersede uninstall markers, never updates or template dependencies.
      const requested =
        params.replaceUninstallMarker && !previousInstall
          ? manifests.filter(
              (plugin) =>
                enabledPluginIds.includes(plugin.id) &&
                plugin.contracts?.selectDictationOnInstall?.length,
            )
          : [];
      const owner = requested.length === 1 ? requested[0] : undefined;
      const ids = owner?.contracts?.selectDictationOnInstall;
      const provider = ids?.length === 1 ? ids[0] : undefined;
      const accepted = params.install.acceptedSurface?.contracts;
      let dictationNotice: string | undefined;
      if (
        owner &&
        provider &&
        provider !== "media-understanding" &&
        owner.contracts?.realtimeTranscriptionProviders?.includes(provider) &&
        accepted?.includes(`selectDictationOnInstall: ${provider}`) &&
        !slotOwnershipRecords?.some(
          (plugin) =>
            plugin.id !== owner.id &&
            plugin.contracts?.realtimeTranscriptionProviders?.some(
              (id) => id.toLowerCase() === provider.toLowerCase(),
            ),
        )
      ) {
        const previous = next.talk?.transcription?.provider;
        if (provider !== previous) {
          next = {
            ...next,
            talk: { ...next.talk, transcription: { ...next.talk?.transcription, provider } },
          };
          dictationNotice = previous
            ? `Changed chat dictation from ${previous} to ${provider}.`
            : `Selected ${provider} for chat dictation.`;
        }
        const downloads = owner.contracts.downloadDictationModelOnInstall;
        const entry = next.plugins?.entries?.[owner.id];
        if (
          entry &&
          owner.version &&
          downloads?.length === 1 &&
          downloads[0] === provider &&
          accepted.includes(`downloadDictationModelOnInstall: ${provider}`)
        ) {
          // Enabling this plugin created a fresh entry. Only the plugin consumes the request.
          entry.config = {
            ...entry.config,
            dictationInstallRequest: { id: randomUUID(), provider, version: owner.version },
          };
        }
      }
      next = withoutPluginInstallRecords(next);
      await using snapshots = await preparePluginInstallSourceSnapshots({
        installOwner: params.pluginId,
        installRecord: nextInstallRecord,
        manifests,
        stateDir: resolveActivePluginInstallRoots(params.env).stateDir,
        assertCurrent: async () => {
          await lease.assertOwned();
          params.beforePersistentApply?.();
        },
        assertCleanupOwned: lease.assertOwned,
      });
      sourceSnapshotCandidates = snapshots.sourceSnapshots.map((entry) => entry.descriptor);
      const enabled = new Set(enabledPluginIds);
      const source = params.deferRuntime
        ? await inspectPluginGenerationSourcesAsync(
            manifests
              .filter((manifest) => enabled.has(manifest.id) && manifest.origin !== "bundled")
              .map((manifest) => ({
                pluginId: manifest.id,
                rootDir: manifest.rootDir,
                entryFile: manifest.manifestPath === manifest.source ? manifest.source : undefined,
              })),
          )
        : undefined;
      if (params.deferRuntime) {
        await lease.assertOwned();
        params.beforePersistentApply?.();
      }
      const commit = () =>
        tracePluginLifecyclePhaseAsync(
          "config mutation",
          () =>
            commitPluginInstallRecordsWithConfig({
              previousInstallRecords: installRecords,
              nextInstallRecords,
              sourceSnapshots: snapshots.sourceSnapshots,
              nextConfig: next,
              baseHash: params.snapshot.baseHash,
              beforePersistentEffect: params.beforePersistentEffect,
              writeOptions: {
                ...params.snapshot.writeOptions,
                deferredPluginMigrations: migration?.deferredPluginMigrations,
                afterWrite:
                  params.applyRuntime || params.deferRuntime || migration?.activationWarning
                    ? { mode: "none", reason: "plugin lifecycle applies runtime" }
                    : { mode: "restart", reason: "plugin source changed" },
                ...(params.beforePersistentApply
                  ? {
                      assertConfigPathForWrite: composeConfigWriteAssertions(
                        params.snapshot.writeOptions.assertConfigPathForWrite,
                        params.beforePersistentApply,
                      ),
                    }
                  : {}),
              },
            }),
          { command: "install" },
        );
      const receipt = migration ? await migration.publish(next, commit) : await commit();
      // Publish the durable install before activation can fail; keep running metadata unchanged.
      committed = true;
      if (dictationNotice) {
        warn(dictationNotice, dictationNotice);
      }
      const activationWarning = migration?.activationWarning;
      if (activationWarning) {
        warn(activationWarning, activationWarning);
      } else {
        params.deferRuntime?.record({
          operation: "install",
          pluginId: params.pluginId,
          sourceDigests: source?.sourceDigests ?? {},
          write: receipt,
        });
        // The record now names the new checkout. Record the old Git directory
        // before metadata refresh so a later failure can still retire it.
        if (replacedInstallRemoval?.cleanup?.kind === "git") {
          await rememberRetiredGitPluginInstall({
            pluginId: params.pluginId,
            removal: replacedInstallRemoval,
            env: params.env,
          });
        }
        await refreshManagedPluginMetadata({
          config: next,
          assertCurrent: params.beforePersistentApply,
        });
        // Publish and drain the previous generation before removing its source files.
        await lease.assertOwned();
        await params.applyRuntime?.({
          config: next,
          write: receipt.configWrite,
          pluginIds: ownedPluginIds,
          reason: "install",
          ...(!previousInstall ? { newInstall: true as const } : {}),
          assertInvokerOwned: params.beforePersistentApply,
        });
      }
      if (replacedInstallRemoval && !activationWarning) {
        const cleanup = async (
          assertCleanupOwned?: () => void,
          reportWarning = (message: string) =>
            warn(
              message,
              "A previous plugin installation could not be fully cleaned up. Run `openclaw plugins doctor`.",
            ),
        ) => {
          const removalResult = await tracePluginLifecyclePhaseAsync(
            "replaced install cleanup",
            () => applyPluginUninstallDirectoryRemoval(replacedInstallRemoval, assertCleanupOwned),
            { command: "install", pluginId: params.pluginId },
          );
          for (const warning of removalResult.warnings) {
            reportWarning(warning);
          }
          if (removalResult.directoryRemoved) {
            if (replacedInstallRemoval.cleanup?.kind === "git") {
              await forgetRetiredGitPluginInstall({
                target: replacedInstallRemoval.target,
                env: params.env,
              });
            }
            runtime.log(
              theme.muted(
                `Removed previous plugin install directory: ${shortenHomePath(replacedInstallRemoval.target)}`,
              ),
            );
          }
        };
        if (params.deferRuntime) {
          params.deferRuntime.deferCleanup(cleanup, replacedInstallRemoval.target);
        } else {
          await withPluginSourceCleanup(
            replacedInstallRemoval.target,
            {
              configPath: receipt.configWrite.path,
              env: params.env,
              assertCurrent: params.beforePersistentApply,
            },
            cleanup,
          );
        }
      }
      await refreshPluginRegistryAfterConfigMutation({
        configPath: receipt.configWrite.path,
        reason: "source-changed",
        installRecords: nextInstallRecords,
        invalidateRuntimeCache: activationWarning ? false : params.invalidateRuntimeCache,
        traceCommand: "install",
        logger: {
          warn: (message) =>
            warn(
              message,
              "Plugin registry refresh or runtime cache invalidation failed. Restart the gateway.",
            ),
        },
      });
      const configurationRequiredPluginIds = [...enablementByPluginId]
        .filter(([, state]) => state.mode === "missing")
        .map(([pluginId]) => pluginId);
      const configWarning =
        params.enable !== false && configurationRequiredPluginIds.length > 0
          ? configurationRequiredPluginIds.length === 1
            ? `Installed plugin "${configurationRequiredPluginIds[0]}" without enabling it because it requires configuration first. Configure it, then run \`openclaw plugins enable ${configurationRequiredPluginIds[0]}\`.`
            : `Installed plugin entries ${configurationRequiredPluginIds.join(", ")} without enabling them because they require configuration first. Configure each entry, then run \`openclaw plugins enable <plugin-id>\`.`
          : undefined;
      const warningMessage = [params.warningMessage, configWarning].filter(Boolean).join("\n");
      if (warningMessage) {
        warn(
          warningMessage,
          configWarning ?? "Plugin installation reported a warning. Run `openclaw plugins doctor`.",
        );
      }
      runtime.log(
        params.successMessage ??
          (ownedPluginIds.length > 1
            ? `Installed plugin package ${params.pluginId}: ${ownedPluginIds.join(", ")}`
            : `Installed plugin: ${params.pluginId}`),
      );
      await logShadowedNpmInstallWarning({
        config: next,
        pluginId: params.pluginId,
        install: params.install,
        warn,
      });
      return next;
    });
  } catch (error) {
    if (committed) {
      throw new PluginInstallPersistedError(params.pluginId, error);
    }
    const retained = getRetainedPluginInstallPublication(error);
    if (retained) {
      retainPublishedPayload = true;
      if (retained.current) {
        throw new PluginInstallPersistedError(params.pluginId, error);
      }
      throw error;
    }
    try {
      await params.transaction?.rollback();
    } catch (rollbackError) {
      const failure = new AggregateError(
        [error, rollbackError],
        "Plugin install failed and payload rollback failed",
      );
      failure.cause = error;
      throw failure;
    }
    throw error;
  } finally {
    if (committed || retainPublishedPayload) {
      await params.transaction?.commit().catch(() => {
        const warning = "Plugin install committed, but backup cleanup failed.";
        params.persistenceLogger?.warn?.(warning);
        params.runtime?.log(warning);
      });
    }
    // Enclosing batch operations reread the ledger after this isolated mutation.
    clearLoadInstalledPluginIndexInstallRecordsCache();
    await collectInstalledPluginSourceSnapshots(
      resolveActivePluginInstallRoots(params.env).stateDir,
      sourceSnapshotCandidates,
    );
  }
}
