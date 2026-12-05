import { sanitizeForLog } from "../../../packages/terminal-core/src/ansi.js";
import { resolveAgentWorkspaceDir, tryResolveSoleAgentId } from "../../agents/agent-scope.js";
import {
  applyPluginAutoEnableAsync,
  materializePluginAutoEnableCandidates,
} from "../../config/plugin-auto-enable.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { HealthFinding } from "../../flows/health-checks.js";
import {
  DEFERRED_UPDATE_MODEL_RETIREMENT_WARNING,
  hasDeferredUpdateModelRetirement,
  recordUpdateModelRetirement,
} from "../../infra/update-deferred-model-retirement.js";
import type { PluginCapabilityConsentHandler } from "../../plugins/capability-consent.js";
import type { PluginMetadataSnapshotScopeRunner } from "../../plugins/current-plugin-metadata-snapshot.js";
import { preparePluginDoctorContractModules } from "../../plugins/doctor-contract-preparation.js";
import { loadInstalledPluginIndex } from "../../plugins/installed-plugin-index.js";
import { VERSION_BOUND_RUNTIME_PLUGIN_POLICY_IDS_BY_SURFACE } from "../../plugins/official-runtime-plugins.js";
import {
  loadPluginMetadataSnapshot,
  type PluginMetadataSnapshot,
} from "../../plugins/plugin-metadata-snapshot.js";
import { repairMergedGatewayOwnerProfile } from "../../state/user-profiles-owner-migration.js";
import { migrateLegacyTailscaleProfileIdentities } from "../../state/user-profiles-tailscale-migration.js";
import {
  collectOpenAICodexAuthProfileStoreIdMap,
  maybeRepairLegacyAuthProfileStores,
} from "../doctor-auth-flat-profiles.js";
import { maybeRepairPluginOpenClawHostLinks } from "../doctor-plugin-host-links.js";
import { maybeRepairStaleManagedNpmBundledPlugins } from "../doctor-plugin-registry.js";
import { repairAuthProfileMigration } from "./auth-profile-repair.js";
import { maybeRepairGroupAllowFromFallback } from "./shared/allowfrom-fallback-migration.js";
import { maybeRepairAllowlistPolicyAllowFrom } from "./shared/allowlist-policy-repair.js";
import { maybeRepairBundledPluginLoadPaths } from "./shared/bundled-plugin-load-paths.js";
import {
  collectChannelDoctorCompatibilityMutations,
  createChannelDoctorEmptyAllowlistPolicyHooks,
  collectChannelDoctorRepairMutations,
} from "./shared/channel-doctor.js";
import { maybeRepairCodexRoutes } from "./shared/codex-route-warnings.js";
import {
  applyDoctorConfigMutation,
  type DoctorConfigMutationState,
} from "./shared/config-mutation-state.js";
import { maybeRepairContextEngineHostCompatibility } from "./shared/context-engine-host-compat.js";
import { maybeRepairContextEnginePluginIdSelector } from "./shared/context-engine-plugin-id-selector.js";
import { scanEmptyAllowlistPolicyWarnings } from "./shared/empty-allowlist-scan.js";
import { maybeRepairExecSafeBinProfiles } from "./shared/exec-safe-bins.js";
import { preserveImplicitOpenAIPrimary } from "./shared/implicit-openai-primary.js";
import {
  assertInstalledPluginIdRecoveryCurrent,
  recoverInstalledPluginConfigIds,
  type InstalledPluginIdRecovery,
} from "./shared/installed-plugin-id-recovery.js";
import { maybeRepairInvalidPluginConfig } from "./shared/invalid-plugin-config.js";
import type { BlockedLegacyOpenAICodexProviderPlan } from "./shared/legacy-config-migrations.runtime.models.js";
import { repairMissingConfiguredPluginInstalls } from "./shared/missing-configured-plugin-install.js";
import { prepareExplicitModelReplacement } from "./shared/model-replacement-preparation.js";
import { maybeRepairOpenPolicyAllowFrom } from "./shared/open-policy-allowfrom.js";
import {
  resolveConfigWideDoctorPluginMetadataSnapshot,
  type DoctorPluginMetadataSnapshotState,
} from "./shared/plugin-metadata-snapshot-scope.js";
import { removeStalePluginRuntimeSymlinks } from "./shared/plugin-runtime-symlinks.js";
import { repairStaleAgentModelRefs } from "./shared/stale-agent-model-ref-repair.js";
import { maybeRepairStaleConfiguredAuthOrders } from "./shared/stale-auth-order.js";
import { repairStaleOAuthProfileShadows } from "./shared/stale-oauth-profile-shadows.js";
import { maybeRepairStalePluginConfig } from "./shared/stale-plugin-config.js";
import { maybeRepairStaleSubagentAllowlists } from "./shared/stale-subagent-allowlist.js";
import { isUpdatePackageSwapInProgress } from "./shared/update-phase.js";

/** Run doctor auto-repairs in dependency order and collect sanitized user notes. */
export async function runDoctorRepairSequence(params: {
  state: DoctorConfigMutationState;
  doctorFixCommand: string;
  modelReplacements?: readonly import("./shared/model-replacement.js").DoctorModelReplacement[];
  installedPluginIdRecovery?: InstalledPluginIdRecovery;
  env?: NodeJS.ProcessEnv;
  blockedCodexProviderPlan?: BlockedLegacyOpenAICodexProviderPlan;
  pluginMetadataSnapshotState?: DoctorPluginMetadataSnapshotState;
  runWithPluginMetadataSnapshot?: PluginMetadataSnapshotScopeRunner;
  onCapabilityConsent?: PluginCapabilityConsentHandler;
  reportFindings?: (findings: readonly HealthFinding[], warnings?: readonly string[]) => void;
}): Promise<{
  state: DoctorConfigMutationState;
  /** Notes for repairs already committed to durable state (SQLite/filesystem). */
  changeNotes: string[];
  /** Notes for candidate-config mutations that are durable only after the config write. */
  configChangeNotes: string[];
  warningNotes: string[];
  repairWarningNotes: string[];
  advisoryNotes: string[];
  displayWarningNotes: string[];
  findings: readonly HealthFinding[];
  authProfilesRepaired: boolean;
  modelRetirementRepairRan: boolean;
  modelRetirementBlockers: string[];
  openAICodexAuthProfileIdMap?: ReadonlyMap<string, string>;
  cronBindingRenameProofs?: import("./cron/inference-binding-rename.js").CronBindingRenameProofs;
  retiredModelRefConfig?: Pick<OpenClawConfig, "agents" | "models">;
  pluginMetadataSnapshot?: PluginMetadataSnapshot;
  installedPluginIdRecovery: InstalledPluginIdRecovery;
}> {
  let state = params.state;
  const pluginMetadataSnapshotState = params.pluginMetadataSnapshotState ?? {};
  const changeNotes: string[] = [];
  const configChangeNotes: string[] = [];
  const warningNotes: string[] = [];
  const advisoryNotes: string[] = [];
  const env = params.env ?? process.env;
  await assertInstalledPluginIdRecoveryCurrent(
    state.candidate,
    params.installedPluginIdRecovery,
    env,
  );
  let modelRetirementRepairRan = false;
  const modelRetirementBlockers: string[] = [];
  let retiredModelRefConfig: Pick<OpenClawConfig, "agents" | "models"> | undefined;
  const resolveCurrentPluginMetadataScope = () => {
    const config = state.candidate;
    const soleAgentId = tryResolveSoleAgentId(config);
    return {
      config,
      workspaceDir: soleAgentId ? resolveAgentWorkspaceDir(config, soleAgentId, env) : undefined,
    };
  };
  const sanitizeLines = (lines: string[]) => lines.map((line) => sanitizeForLog(line)).join("\n");
  const appendNotes = (notes: string[], lines: string[] | undefined): void => {
    if (lines && lines.length > 0) {
      notes.push(sanitizeLines(lines));
    }
  };
  const appendRepairNotes = (repair: {
    changes: string[];
    warnings?: string[];
    notices?: string[];
  }): void => {
    appendNotes(changeNotes, repair.changes);
    appendNotes(warningNotes, repair.warnings);
    appendNotes(warningNotes, repair.notices);
  };
  const runWithCurrentPluginMetadata = <T>(run: () => T): T => {
    if (!params.runWithPluginMetadataSnapshot) {
      return run();
    }
    return params.runWithPluginMetadataSnapshot(resolveCurrentPluginMetadataScope(), run);
  };

  const applyMutation = (mutation: {
    config: DoctorConfigMutationState["candidate"];
    changes: string[];
    warnings?: string[];
  }) => {
    if (mutation.changes.length > 0) {
      // Candidate-only mutation: report as applied only after the config write lands.
      appendNotes(configChangeNotes, mutation.changes);
      state = applyDoctorConfigMutation({
        state,
        mutation,
        shouldRepair: true,
      });
    }
    appendNotes(warningNotes, mutation.warnings);
  };
  type RepairMutation = Parameters<typeof applyMutation>[0];
  type RepairStage = (
    config: DoctorConfigMutationState["candidate"],
  ) => RepairMutation | Promise<RepairMutation>;
  const applyRepairStages = async (stages: readonly RepairStage[]): Promise<void> => {
    for (const repair of stages) {
      // Each descriptor consumes the previous repair's candidate; changing the
      // order can break owner repairs, allowlist inheritance, or upgrade safety.
      applyMutation(await runWithCurrentPluginMetadata(() => repair(state.candidate)));
    }
  };

  const collectCurrentChannelRepairs = () =>
    runWithCurrentPluginMetadata(() =>
      collectChannelDoctorRepairMutations({
        cfg: state.candidate,
        doctorFixCommand: params.doctorFixCommand,
        env,
      }),
    );
  await runWithCurrentPluginMetadata(() =>
    preparePluginDoctorContractModules({
      config: state.candidate,
      env,
      surfaces: ["configRepair"],
    }),
  );
  for (const mutation of await collectCurrentChannelRepairs()) {
    applyMutation(mutation);
  }
  applyMutation(maybeRepairBundledPluginLoadPaths(state.candidate, env));
  const staleManagedNpmBundledPluginRepair = maybeRepairStaleManagedNpmBundledPlugins({
    config: state.candidate,
    env,
    prompter: { shouldRepair: true },
  });
  const repairedPluginOpenClawHostLinks = await maybeRepairPluginOpenClawHostLinks({
    env,
    prompter: { shouldRepair: true },
  });
  // Later auth diagnostics and session repairs consume only canonical credentials.
  const authFieldRepair = await maybeRepairLegacyAuthProfileStores({
    cfg: state.candidate,
    env,
    profileIdMap: new Map(),
  });
  const authFieldWarningsStart = warningNotes.length;
  appendRepairNotes(authFieldRepair);
  const authFieldWarningsEnd = warningNotes.length;
  const codexRouteRepair = runWithCurrentPluginMetadata(() =>
    maybeRepairCodexRoutes({
      cfg: state.candidate,
      env,
      blockedProviderPlan: params.blockedCodexProviderPlan,
    }),
  );
  applyMutation({
    config: codexRouteRepair.cfg,
    changes: codexRouteRepair.changes,
    warnings: codexRouteRepair.warnings,
  });
  appendNotes(advisoryNotes, codexRouteRepair.advisories);
  // Auth JSON is archived below; retain its exact collision-aware profile map
  // so durable session selections can follow the same account after import.
  let openAICodexAuthProfileIdMap: ReadonlyMap<string, string> =
    collectOpenAICodexAuthProfileStoreIdMap({
      cfg: state.candidate,
      env,
    });
  // Host compatibility must inspect the engine the selector repair resolves, not a stale plugin ID.
  applyMutation(
    runWithCurrentPluginMetadata(() =>
      maybeRepairContextEnginePluginIdSelector(state.candidate, env),
    ),
  );
  applyMutation(
    await runWithCurrentPluginMetadata(() =>
      maybeRepairContextEngineHostCompatibility({
        cfg: state.candidate,
        doctorFixCommand: params.doctorFixCommand,
        env,
      }),
    ),
  );
  const missingConfiguredPluginInstallRepair = await runWithCurrentPluginMetadata(() =>
    repairMissingConfiguredPluginInstalls({
      cfg: state.candidate,
      env,
      repairVersionDrift: true,
      ...(params.onCapabilityConsent ? { onCapabilityConsent: params.onCapabilityConsent } : {}),
      ...(staleManagedNpmBundledPluginRepair
        ? { baselineRecords: staleManagedNpmBundledPluginRepair.installRecords }
        : {}),
    }),
  );
  const repairedPluginIds = missingConfiguredPluginInstallRepair.repairedPluginIds ?? [];
  if (
    staleManagedNpmBundledPluginRepair ||
    repairedPluginOpenClawHostLinks ||
    missingConfiguredPluginInstallRepair.pluginInventoryChanged
  ) {
    pluginMetadataSnapshotState.inventoryChanged = true;
    // Inventory repair changes the authoritative plugin generation. Replace the
    // shared Doctor base before later discovery so nested scopes cannot reuse stale metadata.
    const currentScope = { ...resolveCurrentPluginMetadataScope(), env };
    pluginMetadataSnapshotState.current = runWithCurrentPluginMetadata(() =>
      resolveConfigWideDoctorPluginMetadataSnapshot({
        snapshot: loadPluginMetadataSnapshot({
          ...currentScope,
          // Later Doctor contributions reuse this cache owner. Carry the committed
          // records into it so registry refresh cannot restore the pre-repair base.
          index: loadInstalledPluginIndex({
            ...currentScope,
            installRecords: missingConfiguredPluginInstallRepair.records,
          }),
        }),
        config: currentScope.config,
        env,
      }),
    );
  }
  const installedPluginRecovery = await recoverInstalledPluginConfigIds(state.candidate, env, {
    previousRecovery: params.installedPluginIdRecovery,
    repairedPluginIds,
    records: missingConfiguredPluginInstallRepair.records,
  });
  applyMutation(installedPluginRecovery);
  await runWithCurrentPluginMetadata(() =>
    preparePluginDoctorContractModules({
      config: state.candidate,
      env,
      surfaces: ["configRepair"],
    }),
  );
  appendNotes(warningNotes, installedPluginRecovery.notices);
  const applyConfiguredPluginActivation = () =>
    runWithCurrentPluginMetadata(() =>
      applyPluginAutoEnableAsync({
        config: state.candidate,
        env,
        manifestRegistry: pluginMetadataSnapshotState.current?.manifestRegistry,
      }),
    );
  if (missingConfiguredPluginInstallRepair.changes.length > 0) {
    appendNotes(changeNotes, missingConfiguredPluginInstallRepair.changes);
    applyMutation(await applyConfiguredPluginActivation());
    if (repairedPluginIds.length > 0) {
      applyMutation(
        materializePluginAutoEnableCandidates({
          config: state.candidate,
          env,
          manifestRegistry: pluginMetadataSnapshotState.current?.manifestRegistry,
          candidates: repairedPluginIds.map((pluginId) => ({
            pluginId,
            kind: "configured-plugin-repaired" as const,
          })),
        }),
      );
      // Missing external plugins cannot expose their doctor contracts until
      // installation completes. Normalize legacy shapes before channel repair
      // so later validation and gateway restart consume canonical config.
      const channelCompatibilityMutations = await runWithCurrentPluginMetadata(() =>
        collectChannelDoctorCompatibilityMutations(state.candidate, {
          env,
        }),
      );
      for (const mutation of channelCompatibilityMutations) {
        applyMutation(mutation);
      }
      for (const mutation of await collectCurrentChannelRepairs()) {
        applyMutation(mutation);
      }
    }
  }
  appendNotes(warningNotes, missingConfiguredPluginInstallRepair.warnings);
  appendNotes(warningNotes, missingConfiguredPluginInstallRepair.notices);
  const failedPluginIds = missingConfiguredPluginInstallRepair.failedPluginIds ?? [];
  const hasUnscopedInstallRepairWarnings =
    missingConfiguredPluginInstallRepair.warnings.length > 0 && failedPluginIds.length === 0;
  const packageSwapInProgress = isUpdatePackageSwapInProgress(env);
  const pluginInstallRepairConverged =
    !packageSwapInProgress && failedPluginIds.length === 0 && !hasUnscopedInstallRepairWarnings;
  const repairStalePluginConfig = (candidate: OpenClawConfig) =>
    runWithCurrentPluginMetadata(() =>
      maybeRepairStalePluginConfig(candidate, env, {
        preservePluginIds: [...failedPluginIds, ...installedPluginRecovery.preservePluginIds],
        // A host-version-bound runtime can be absent between core swap and package
        // convergence. Preserve its allow, deny, and explicit enable/disable policy.
        surfacePreservePluginIds: VERSION_BOUND_RUNTIME_PLUGIN_POLICY_IDS_BY_SURFACE,
      }),
    );
  if (!packageSwapInProgress && !hasUnscopedInstallRepairWarnings) {
    applyMutation(repairStalePluginConfig(state.candidate));
  }
  await applyRepairStages([
    maybeRepairInvalidPluginConfig,
    maybeRepairAllowlistPolicyAllowFrom,
    maybeRepairOpenPolicyAllowFrom,
    maybeRepairGroupAllowFromFallback,
    maybeRepairStaleSubagentAllowlists,
  ]);

  const emptyAllowlistWarnings = await runWithCurrentPluginMetadata(async () =>
    scanEmptyAllowlistPolicyWarnings(state.candidate, {
      doctorFixCommand: params.doctorFixCommand,
      ...(await createChannelDoctorEmptyAllowlistPolicyHooks({ cfg: state.candidate, env })),
    }),
  );
  appendNotes(warningNotes, emptyAllowlistWarnings);

  await applyRepairStages([maybeRepairExecSafeBinProfiles]);
  appendRepairNotes(migrateLegacyTailscaleProfileIdentities({ env }));
  appendRepairNotes(repairMergedGatewayOwnerProfile({ env, shouldRepair: true }));
  appendRepairNotes(await removeStalePluginRuntimeSymlinks());
  const staleOAuthShadowRepair = await repairStaleOAuthProfileShadows({
    cfg: state.candidate,
    env,
  });
  appendRepairNotes(staleOAuthShadowRepair);
  const authRepair = await repairAuthProfileMigration({
    cfg: state.candidate,
    env,
    prompter: { shouldRepair: true, confirmAutoFix: async () => true },
    profileIdMap: openAICodexAuthProfileIdMap,
  });
  appendNotes(changeNotes, authRepair.storeChanges);
  openAICodexAuthProfileIdMap = authRepair.profileIdMap;
  const cronBindingRenameProofs = authRepair.cronBindingRenameProofs;
  params.reportFindings?.(authRepair.findings, [
    ...new Set([...authFieldRepair.warnings, ...authRepair.warnings]),
  ]);
  const authWarningsStart = warningNotes.length;
  applyMutation(authRepair);
  const authWarningsEnd = warningNotes.length;
  const staleAuthOrderRepair = await maybeRepairStaleConfiguredAuthOrders({
    cfg: state.candidate,
    env,
  });
  applyMutation(staleAuthOrderRepair);
  if (pluginInstallRepairConverged) {
    // Route retirement reads canonical credentials. Finish auth migration first,
    // and preserve model refs while configured plugin installation needs a retry.
    if (params.modelReplacements?.length) {
      appendRepairNotes(
        await prepareExplicitModelReplacement({
          cfg: state.candidate,
          env,
          choices: params.modelReplacements,
        }),
      );
    }
    modelRetirementBlockers.push(
      ...[
        state.pendingChanges && "model-retirement.pending-changes",
        changeNotes.length > 0 && "model-retirement.change-notes",
        warningNotes.length > 0 && "model-retirement.warning-notes",
        codexRouteRepair.warnings.length > 0 && "model-retirement.warning-notes.codex-routes",
        authRepair.findings.length > 0 && "model-retirement.auth-findings",
        Boolean(params.modelReplacements?.length) && "model-retirement.model-replacements",
      ].filter((blocker): blocker is string => Boolean(blocker)),
    );
    // Before stale-ref repair, so the preserved primary is checked like any configured model.
    const primaryRepair = await preserveImplicitOpenAIPrimary(state.candidate, { env });
    applyMutation(primaryRepair);
    const modelRepair = repairStaleAgentModelRefs(state.candidate, {
      modelReplacements: params.modelReplacements,
      env,
      pluginMetadataSnapshot: pluginMetadataSnapshotState.current,
    });
    retiredModelRefConfig = modelRepair.retiredModelRefConfig;
    applyMutation(modelRepair);
    // The restored primary can select a plugin runtime absent during initial activation.
    if (primaryRepair.changes.length > 0) {
      applyMutation(await applyConfiguredPluginActivation());
    }
    modelRetirementRepairRan =
      modelRepair.warnings.length === 0 && hasDeferredUpdateModelRetirement(env);
    if (modelRepair.warnings.length > 0) {
      modelRetirementBlockers.push("model-retirement.model-repair-warnings");
    }
  } else if (
    packageSwapInProgress &&
    (await hasRepairsAwaitingPluginConvergence({
      candidate: state.candidate,
      blocked:
        failedPluginIds.length > 0 ||
        hasUnscopedInstallRepairWarnings ||
        Boolean(params.modelReplacements?.length),
      installRepair: missingConfiguredPluginInstallRepair,
      repairStalePluginConfig,
      env,
      pluginMetadataSnapshot: pluginMetadataSnapshotState.current,
    }))
  ) {
    // A recorded deferral makes the updater run a second Doctor after plugin convergence.
    recordUpdateModelRetirement("deferred", env);
    warningNotes.push(DEFERRED_UPDATE_MODEL_RETIREMENT_WARNING);
  }
  if (!modelRetirementRepairRan && modelRetirementBlockers.length === 0) {
    modelRetirementBlockers.push("model-retirement");
  }
  const authProfilesRepaired =
    authFieldRepair.changes.length > 0 ||
    staleOAuthShadowRepair.changes.length > 0 ||
    authRepair.storeChanges.length > 0;

  return {
    state,
    changeNotes,
    configChangeNotes,
    warningNotes: [...warningNotes, ...advisoryNotes],
    repairWarningNotes: warningNotes,
    advisoryNotes,
    displayWarningNotes: [
      ...warningNotes.slice(0, authFieldWarningsStart),
      ...warningNotes.slice(authFieldWarningsEnd, authWarningsStart),
      ...warningNotes.slice(authWarningsEnd),
      ...advisoryNotes,
    ],
    findings: authRepair.findings,
    authProfilesRepaired,
    modelRetirementRepairRan,
    modelRetirementBlockers,
    installedPluginIdRecovery: installedPluginRecovery.recovery,
    ...(retiredModelRefConfig ? { retiredModelRefConfig } : {}),
    openAICodexAuthProfileIdMap,
    cronBindingRenameProofs,
    ...(pluginMetadataSnapshotState.current
      ? { pluginMetadataSnapshot: pluginMetadataSnapshotState.current }
      : {}),
  };
}

/**
 * During a package swap, model retirement and stale plugin config repair wait for plugin
 * convergence because a plugin can still be missing or about to change. With no plugin install
 * record and no install repair pending, convergence has nothing to change, and the post-convergence
 * Doctor would start from this candidate with the same plugin inventory. If those repairs would
 * then change and warn nothing, there is nothing to wait for. Any other result keeps the wait.
 */
async function hasRepairsAwaitingPluginConvergence(params: {
  candidate: OpenClawConfig;
  blocked: boolean;
  installRepair: Pick<
    Awaited<ReturnType<typeof repairMissingConfiguredPluginInstalls>>,
    "changes" | "warnings" | "notices" | "records"
  >;
  repairStalePluginConfig: (candidate: OpenClawConfig) => {
    config: OpenClawConfig;
    changes: string[];
    warnings?: string[];
  };
  env: NodeJS.ProcessEnv;
  pluginMetadataSnapshot?: PluginMetadataSnapshot;
}): Promise<boolean> {
  const { installRepair } = params;
  if (
    params.blocked ||
    installRepair.changes.length > 0 ||
    installRepair.warnings.length > 0 ||
    (installRepair.notices?.length ?? 0) > 0 ||
    Object.keys(installRepair.records ?? {}).length > 0
  ) {
    return true;
  }
  // The same repairs, in the order the post-convergence pass runs them, on a private copy.
  const steps = [
    (cfg: OpenClawConfig) => params.repairStalePluginConfig(cfg),
    (cfg: OpenClawConfig) => preserveImplicitOpenAIPrimary(cfg, { env: params.env }),
    (cfg: OpenClawConfig) =>
      repairStaleAgentModelRefs(cfg, {
        env: params.env,
        pluginMetadataSnapshot: params.pluginMetadataSnapshot,
      }),
  ];
  let candidate = structuredClone(params.candidate);
  for (const step of steps) {
    const result: { config: OpenClawConfig; changes: string[]; warnings?: string[] } =
      await step(candidate);
    if (result.changes.length > 0 || (result.warnings?.length ?? 0) > 0) {
      return true;
    }
    candidate = result.config;
  }
  return false;
}
