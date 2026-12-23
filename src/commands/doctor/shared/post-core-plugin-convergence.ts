// Reconciles configured plugin installs after the core package update has completed.
import path from "node:path";
import { PLUGIN_CAPABILITY_CONSENT_REQUIRED } from "../../../../packages/gateway-protocol/src/capability-consent-error-details.js";
import { readConfigFileSnapshotForWrite } from "../../../config/config.js";
import { applyPluginAutoEnable } from "../../../config/plugin-auto-enable.js";
import { ensurePluginAllowlisted } from "../../../config/plugins-allowlist.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { PluginInstallRecord } from "../../../config/types.plugins.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { filterRecordsToActive } from "../../../plugins/active-payload-verification.js";
import type { PluginCapabilityConsentHandler } from "../../../plugins/capability-consent.js";
import { resolveEffectivePluginActivationState } from "../../../plugins/config-state.js";
import { prepareConfigForDisabledInstall } from "../../../plugins/enable.js";
import {
  resolveDefaultPluginExtensionsDir,
  resolveDefaultPluginNpmDir,
} from "../../../plugins/install-paths.js";
import { copyPluginInstallTransactionRequest } from "../../../plugins/install-transaction.js";
import { readPersistedInstalledPluginIndexInstallRecordsAsync } from "../../../plugins/installed-plugin-index-records.js";
import { listManagedPluginNpmRootsForInstallRecords } from "../../../plugins/installed-plugin-npm-roots.js";
import { artifactKey } from "../../../plugins/installs.js";
import { resolvePluginManifestInstallOwner } from "../../../plugins/manifest-install-owner.js";
import { loadPluginManifestRegistryCore } from "../../../plugins/manifest-registry.js";
import {
  runPluginPayloadSmokeCheck,
  type PluginPayloadSmokeFailure,
} from "../../../plugins/payload-verification.js";
import { resolvePluginConfigEnablement } from "../../../plugins/plugin-config-enablement.js";
import { withPluginLifecycleLease } from "../../../plugins/plugin-lifecycle-lease.js";
import { repairInstalledOpenClawHostLinks } from "../../../plugins/plugin-peer-link.js";
import { detectPluginVersionDrift } from "../../../plugins/plugin-version-drift.js";
import type { PluginUpdateOutcome } from "../../../plugins/update.js";
import { resolveUserPath } from "../../../utils.js";
import { resolveCompatibilityHostVersion } from "../../../version.js";
// Link mandatory repairs before a package swap can remove this updater's old chunks.
import { maybeRepairStaleManagedNpmBundledPlugins } from "../../doctor-plugin-registry.js";
import {
  recoverInstalledPluginConfigIds,
  type InstalledPluginIdRecovery,
} from "./installed-plugin-id-recovery.js";
import { repairMissingConfiguredPluginInstalls } from "./missing-configured-plugin-install.js";
import { preparePluginUpdateConfigMigration } from "./plugin-update-config-migration.js";
import { isPostCoreConvergencePass, resolvePostCoreConvergenceEnv } from "./update-phase.js";

type PostCoreConvergenceWarning = {
  kind?: "load" | "repair";
  pluginId?: string;
  reason: string;
  message: string;
  guidance: string[];
};

type PostCoreConvergenceResult = {
  config: OpenClawConfig;
  configChanges: string[];
  installedPluginIdRecovery: InstalledPluginIdRecovery;
  changes: string[];
  notices?: PostCoreConvergenceWarning[];
  warnings: PostCoreConvergenceWarning[];
  outcomes?: PluginUpdateOutcome[];
  repairedPluginIds?: string[];
  errored: boolean;
  smokeFailures: PluginPayloadSmokeFailure[];
  /** Persisted baseline plus repairs; subsequent commits must use this map to avoid lost updates. */
  installRecords: Record<string, PluginInstallRecord>;
};

const REPAIR_GUIDANCE = "Run `openclaw update repair` to retry plugin repair.";
const inspectGuidance = (pluginId: string) =>
  `Run \`openclaw plugins inspect ${pluginId} --runtime --json\` for details.`;

function convergenceNotice(message: string, guidance: string[]): PostCoreConvergenceWarning {
  return { reason: message, message, guidance };
}

function smokeFailureGuidance(failure: PluginPayloadSmokeFailure): string[] {
  if (failure.reason !== "unreadable-package-json") {
    return [REPAIR_GUIDANCE, inspectGuidance(failure.pluginId)];
  }
  const packageJsonPath = failure.installPath
    ? path.join(failure.installPath, "package.json")
    : "the plugin package.json";
  return [
    `Fix file access for ${packageJsonPath} so it is readable by the user running OpenClaw. For EACCES or EPERM, correct its ownership or permissions; otherwise resolve the reported filesystem I/O error, then retry.`,
    inspectGuidance(failure.pluginId),
  ];
}

function formatPeerLinkPackageReadWarning(failure: { error: unknown }): PostCoreConvergenceWarning {
  const message = `Failed to repair installed OpenClaw host peer links: ${failure.error instanceof Error ? failure.error.message : String(failure.error)}`;
  return convergenceNotice(message, [REPAIR_GUIDANCE]);
}

/**
 * Mandatory post-core convergence pass. Runs AFTER the core package files
 * are swapped and the in-update doctor pass has already returned, but BEFORE
 * the gateway is restarted. Transient repair fetch failures stay nonblocking;
 * consent that prevents activation and payload smoke failures are errors.
 * Gateway startup quarantines known payload failures before any module import,
 * then boots with those plugins marked configured-unavailable.
 */
export async function runPostCorePluginConvergence(params: {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  compatibilityHostVersion?: string;
  timeoutMs?: number;
  workTimeoutMs?: number | null;
  /**
   * Optional in-memory install records from earlier post-core steps (e.g.
   * `syncPluginsForUpdateChannel`, `updateNpmInstalledPlugins`) whose
   * mutations have not been persisted to the installed-plugin index yet.
   * When provided, repair layers its mutations on top of these records
   * instead of reading the stale pre-update disk snapshot, and the merged
   * map is what gets persisted and returned via `installRecords`.
   */
  baselineInstallRecords?: Record<string, PluginInstallRecord>;
  /** Only a config-writing caller may plan recovery before smoke-checking that candidate. */
  configPersistence?: "caller";
  onCapabilityConsent?: PluginCapabilityConsentHandler;
  beforePersistentEffect?: () => void;
}): Promise<PostCoreConvergenceResult> {
  return await withPluginLifecycleLease(
    { env: params.env, assertCurrent: params.beforePersistentEffect },
    (lease) =>
      runPostCorePluginConvergenceWithLease({
        ...params,
        beforePersistentEffect: () => lease.assertOwned(),
      }),
  );
}

async function runPostCorePluginConvergenceWithLease(
  params: Parameters<typeof runPostCorePluginConvergence>[0],
): Promise<PostCoreConvergenceResult> {
  const env = resolvePostCoreConvergenceEnv(params.env, params.compatibilityHostVersion);
  const repairVersionDrift = isPostCoreConvergencePass(params.env);
  // Retire obsolete managed shadows before relinking or smoke-checking them. A package that
  // became bundled with the new core must not survive into the next startup's contract graph.
  params.beforePersistentEffect?.();
  const recordsBeforeRepair =
    params.configPersistence === "caller"
      ? ((await readPersistedInstalledPluginIndexInstallRecordsAsync({ env })) ?? {})
      : undefined;
  const staleManagedNpmBundledPluginRepair = maybeRepairStaleManagedNpmBundledPlugins({
    config: params.cfg,
    env,
    prompter: { shouldRepair: true },
    ...(params.baselineInstallRecords ? { installRecords: params.baselineInstallRecords } : {}),
  });
  const convergenceBaseline =
    staleManagedNpmBundledPluginRepair?.installRecords ?? params.baselineInstallRecords;

  const warnings: PostCoreConvergenceWarning[] = [];
  const repair = await repairMissingConfiguredPluginInstalls(
    copyPluginInstallTransactionRequest(params, {
      cfg: params.cfg,
      // App-owned activation reaches this pass before plugin migrations, without CLI cohort sync.
      repairVersionDrift,
      timeoutMs: params.timeoutMs,
      workTimeoutMs: params.workTimeoutMs,
      env,
      ...(convergenceBaseline ? { baselineRecords: convergenceBaseline } : {}),
      onCapabilityConsent: params.onCapabilityConsent,
      onWarning: ({ message, pluginId }) => {
        warnings.push({
          ...(pluginId ? { kind: "repair", pluginId } : {}),
          reason: message,
          message,
          guidance: [REPAIR_GUIDANCE],
        });
      },
      beforePersistentEffect: params.beforePersistentEffect,
    }),
  );
  params.beforePersistentEffect?.();

  const hostLinkInstallRecords = repair.records;
  const hostLinkBeforeEffect = params.beforePersistentEffect;
  let peerLinkChanges: string[] = [];
  let peerLinkWarnings: PostCoreConvergenceWarning[] = [];
  const peerLinkPackageReadFailures: Array<{ error: unknown; packageDir: string }> = [];
  let effectFailure: { error: unknown } | undefined;
  const beforePersistentEffect = hostLinkBeforeEffect
    ? () => {
        if (effectFailure) {
          throw effectFailure.error;
        }
        try {
          hostLinkBeforeEffect?.();
        } catch (error) {
          effectFailure ??= { error };
          throw effectFailure.error;
        }
      }
    : undefined;
  const onPackageReadError = (error: unknown, packageDir: string) => {
    peerLinkPackageReadFailures.push({ error, packageDir });
  };
  try {
    const npmRoots = listManagedPluginNpmRootsForInstallRecords({
      npmRoot: resolveDefaultPluginNpmDir(env),
      installRecords: hostLinkInstallRecords,
      env,
    });
    const { managedRepaired, registeredRepaired } = await repairInstalledOpenClawHostLinks({
      managedNpmRoots: npmRoots,
      installRecords: hostLinkInstallRecords,
      extensionsDir: resolveDefaultPluginExtensionsDir(env),
      env,
      beforePersistentApply: beforePersistentEffect,
      logger: {},
      onPackageReadError,
    });
    if (effectFailure) {
      throw effectFailure.error;
    }
    peerLinkChanges = [
      ...(managedRepaired > 0
        ? [
            `Repaired OpenClaw host peer link(s) for ${managedRepaired} managed npm plugin package(s).`,
          ]
        : []),
      ...(registeredRepaired > 0
        ? [
            `Repaired OpenClaw host peer link(s) for ${registeredRepaired} registered plugin package(s).`,
          ]
        : []),
    ];
  } catch (err) {
    if (effectFailure) {
      throw effectFailure.error;
    }
    beforePersistentEffect?.();
    peerLinkWarnings = [formatPeerLinkPackageReadWarning({ error: err })];
  }
  params.beforePersistentEffect?.();
  warnings.push(...peerLinkWarnings);
  const notices = (repair.notices ?? []).map((message) => convergenceNotice(message, []));

  const records: Record<string, PluginInstallRecord> = repair.records;
  const recovered =
    params.configPersistence === "caller"
      ? await recoverInstalledPluginConfigIds(params.cfg, env)
      : { config: params.cfg, changes: [], notices: [], recovery: new Map() };
  params.beforePersistentEffect?.();
  notices.push(
    ...recovered.notices.map((message) => convergenceNotice(message, [REPAIR_GUIDANCE])),
  );
  // Filter the smoke-check input to active records ONLY: configured /
  // enabled plugins, plus trusted-source-linked official sync targets
  // selected by `filterRecordsToActive`. Without this filter, a stale install
  // record for an inactive plugin could block the update even though the
  // gateway will never load it.
  let config = recovered.config;
  const updatedPluginIds = recordsBeforeRepair
    ? Object.keys(records).filter(
        (id) => artifactKey(records[id]) !== artifactKey(recordsBeforeRepair[id]),
      )
    : [];
  if (updatedPluginIds.length > 0) {
    try {
      const { snapshot } = await readConfigFileSnapshotForWrite({
        skipPluginValidation: true,
        observe: false,
      });
      await using migration = await preparePluginUpdateConfigMigration({
        config: recovered.config,
        snapshot,
        installRecords: records,
        installOwners: updatedPluginIds,
        assertCurrent: () => beforePersistentEffect?.(),
        keepMigratedOnWarning: true,
      });
      config = migration.config;
      if (migration.skippedForDiscovery) {
        const { code, message } = migration.skippedForDiscovery;
        notices.push({ reason: code ?? message, message, guidance: [] });
      }
      // A plugin whose migration fails keeps its settings; the others still migrate.
      for (const message of migration.warnings) {
        const pluginId = updatedPluginIds.find((id) => message.startsWith(`Plugin "${id}" `));
        warnings.push({
          ...convergenceNotice(message, []),
          kind: "load",
          ...(pluginId ? { pluginId } : {}),
        });
      }
    } catch (error) {
      beforePersistentEffect?.();
      for (const pluginId of updatedPluginIds) {
        const message = `Failed to update the settings of plugin "${pluginId}" for its new version: ${formatErrorMessage(error)}. Run \`openclaw doctor --fix\` to retry. If it fails again, run \`openclaw config validate\` and correct the settings it lists before the next Gateway restart.`;
        warnings.push({ ...convergenceNotice(message, []), kind: "load", pluginId });
      }
    }
  }
  // A new install whose required settings are absent stays off, as with
  // `openclaw plugins install`; otherwise the next start refuses the saved config.
  const configChanges = [...recovered.changes];
  if (config !== recovered.config) {
    configChanges.push("Updated plugin settings for the new plugin versions.");
  }
  const newPluginIds = (repair.repairedPluginIds ?? []).filter(
    (pluginId) => convergenceBaseline && !Object.hasOwn(convergenceBaseline, pluginId),
  );
  if (params.configPersistence === "caller" && newPluginIds.length > 0) {
    const manifestRegistry = loadPluginManifestRegistryCore({
      config,
      env,
      installRecords: records,
    });
    // Startup validates the saved config and the one it auto-enables from it.
    const startupConfigs = [
      config,
      applyPluginAutoEnable({ config, env, manifestRegistry }).config,
    ];
    for (const manifest of manifestRegistry.plugins) {
      const { id, origin, channels: channelIds } = manifest;
      if (
        newPluginIds.includes(resolvePluginManifestInstallOwner(manifest) ?? id) &&
        resolvePluginConfigEnablement({ config, pluginId: id, manifest }).mode === "missing" &&
        startupConfigs.some(
          (rootConfig) =>
            resolveEffectivePluginActivationState({ id, origin, channelIds, rootConfig }).activated,
        )
      ) {
        config = prepareConfigForDisabledInstall(config, id);
        if (config.plugins?.allow?.length) {
          config = ensurePluginAllowlisted(config, id);
        }
        configChanges.push(`Disabled plugin "${id}" until it is configured.`);
        notices.push(
          convergenceNotice(
            `Installed plugin "${id}" without enabling it because it requires configuration first. Configure it, then run \`openclaw plugins enable ${id}\`.`,
            [],
          ),
        );
      }
    }
  }
  const smokeRecords = filterRecordsToActive({ cfg: config, records, env });
  const smoke = await runPluginPayloadSmokeCheck({ records: smokeRecords, env });
  if (repairVersionDrift) {
    for (const drift of detectPluginVersionDrift({
      gatewayVersion: resolveCompatibilityHostVersion(env),
      installRecords: smokeRecords,
      config,
    }).drifts) {
      if (drift.source !== "npm") {
        continue;
      }
      warnings.push({
        kind: "repair",
        pluginId: drift.pluginId,
        reason: "plugin-version-mismatch",
        message: `Plugin "${drift.pluginId}" remains at ${drift.installedVersion} after the core update to ${drift.gatewayVersion}.`,
        guidance: [REPAIR_GUIDANCE],
      });
    }
  }
  const resolveInstallRecordPaths = (
    installRecords: Record<string, PluginInstallRecord>,
  ): Set<string> =>
    new Set(
      Object.values(installRecords).flatMap((record) => {
        const installPath = record.installPath?.trim();
        return installPath ? [path.resolve(resolveUserPath(installPath, env))] : [];
      }),
    );
  const knownInstallPaths = resolveInstallRecordPaths(records);
  const activeInstallPaths = resolveInstallRecordPaths(smokeRecords);
  const smokeFailureInstallPaths = new Set(
    smoke.failures.flatMap((failure) =>
      failure.installPath ? [path.resolve(failure.installPath)] : [],
    ),
  );
  for (const failure of peerLinkPackageReadFailures.toSorted((left, right) =>
    left.packageDir.localeCompare(right.packageDir),
  )) {
    // A typed smoke failure owns this exact package and startup quarantines it.
    // Keep the typed diagnostic instead of duplicating it as an unowned warning.
    const packageDir = path.resolve(failure.packageDir);
    const hasTypedFailure = smokeFailureInstallPaths.has(packageDir);
    const belongsToInactivePlugin =
      knownInstallPaths.has(packageDir) && !activeInstallPaths.has(packageDir);
    if (!hasTypedFailure && !belongsToInactivePlugin) {
      warnings.push(formatPeerLinkPackageReadWarning(failure));
    }
  }
  for (const failure of smoke.failures) {
    warnings.push({
      kind: "load",
      pluginId: failure.pluginId,
      reason: `${failure.reason}: ${failure.detail}`,
      message: `Plugin "${failure.pluginId}" failed post-core payload smoke check (${failure.reason}): ${failure.detail}`,
      guidance: smokeFailureGuidance(failure),
    });
  }

  return {
    config,
    configChanges,
    installedPluginIdRecovery: recovered.recovery,
    changes: [
      ...(staleManagedNpmBundledPluginRepair?.removedPluginIds.map(
        (pluginId) => `Removed stale managed install record for bundled plugin "${pluginId}".`,
      ) ?? []),
      ...repair.changes,
      ...peerLinkChanges,
    ],
    notices,
    warnings,
    outcomes: repair.outcomes,
    ...(repair.repairedPluginIds?.length ? { repairedPluginIds: repair.repairedPluginIds } : {}),
    errored:
      repair.outcomes?.some(
        (outcome) =>
          outcome.status === "error" && outcome.code === PLUGIN_CAPABILITY_CONSENT_REQUIRED,
      ) === true || smoke.failures.length > 0,
    smokeFailures: smoke.failures,
    installRecords: records,
  };
}
