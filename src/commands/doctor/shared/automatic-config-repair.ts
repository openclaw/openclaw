import { isDeepStrictEqual } from "node:util";
import { listAgentIds, resolveAgentEffectiveModelPrimary } from "../../../agents/agent-scope.js";
import { formatRecoveryCommand } from "../../../cli/command-format.js";
import {
  applyUnsetPathsForWrite,
  resolveManagedUnsetPathsForWrite,
} from "../../../config/config-path-mutation.js";
import { resolveConfigSnapshotHash, transformConfigFile } from "../../../config/config.js";
import {
  getDeferredPluginMigrationConfigFacts,
  omitDeferredPluginMigrationConfig,
  preserveDeferredPluginMigrationConfig,
  setDeferredPluginMigrationConfigFacts,
} from "../../../config/deferred-plugin-migration-config.js";
import { resolveFutureConfigActionBlock } from "../../../config/future-version-guard.js";
import { isImplicitPrimaryEraConfig } from "../../../config/implicit-primary-era.js";
import { isConfigReadFailure } from "../../../config/io.invalid-config.js";
import { stampConfigWriteMetadata } from "../../../config/io.meta.js";
import { containsConfigIncludeDirective } from "../../../config/io.read-helpers.js";
import { createConfigValidationFailedError } from "../../../config/io.write-errors.js";
import { prepareConfigWriteTopology } from "../../../config/io.write-topology.js";
import { inheritLegacyDefaultAgentId } from "../../../config/legacy.default-agent-owner.js";
import { findLegacyConfigIssues } from "../../../config/legacy.js";
import { configRepairMountRefusal } from "../../../config/mutate.js";
import { resolveIsConfigReadOnly } from "../../../config/paths.js";
import { copyConfigResolutionFactsThroughRewrite } from "../../../config/resolution-facts.js";
import type {
  ConfigFileSnapshot,
  ConfigValidationIssue,
  OpenClawConfig,
} from "../../../config/types.js";
import {
  validateConfigObjectRaw,
  validateConfigObjectWithPlugins,
} from "../../../config/validation.js";
import { withUninspectedPluginWarningScope } from "../../../plugins/discovery-availability.js";
import {
  readPluginDoctorContracts,
  withDeferredPluginDoctorMigrations,
} from "../../../plugins/doctor-contract-registry.js";
import { dedupeByKey } from "../../../shared/dedupe-by-key.js";
import { withArtifactPreservingStateReads } from "../../../state/artifact-preserving-state-reads.js";
import { tryProjectRetiredHeartbeatConfig } from "../../doctor-heartbeat-legacy.js";
import {
  prepareDoctorConfigReferenceSource,
  restoreDoctorConfigReferences,
} from "./config-flow-steps.js";
import { repairGoogleAdaptiveConfig } from "./google-adaptive-config-repair.js";
import { preserveImplicitOpenAIPrimary } from "./implicit-openai-primary.js";
import { canRepairMainConfig } from "./include-migration-ownership.js";
import { applyLegacyDoctorMigrations } from "./legacy-config-compat.js";
import { findDoctorLegacyConfigIssues } from "./legacy-config-issues.js";
import { UTILITY_MODEL_SEPARATION_LEGACY_ISSUE } from "./legacy-config-migrations.runtime.models.js";
import { findRetiredConfigUpgradeRequirement } from "./retired-config-formats.js";

export type AutomaticConfigRepairPlan = {
  config: OpenClawConfig;
  snapshot: ConfigFileSnapshot;
  changes: string[];
  writeConfig: OpenClawConfig;
  googleAdaptiveConfigMigrated?: boolean;
  env?: NodeJS.ProcessEnv;
};

export function canPlanAutomaticConfigRepair(snapshot: ConfigFileSnapshot): boolean {
  return (
    snapshot.exists &&
    snapshot.raw !== null &&
    !isConfigReadFailure(snapshot) &&
    !snapshot.issues.some((issue) => issue.errorCode === "CONFIG_SOURCE_INVALID") &&
    !findRetiredConfigUpgradeRequirement(
      snapshot.sourceConfigBeforeMigrations ?? snapshot.sourceConfig,
    )
  );
}

async function prepareAutomaticConfigRepairWrite(
  snapshot: ConfigFileSnapshot,
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
) {
  const unsetPaths = resolveManagedUnsetPathsForWrite(undefined);
  const topology = await prepareConfigWriteTopology({
    snapshot,
    nextConfig: config,
    options: { persistCanonicalAgentRoster: true },
    unsetPaths,
    env,
  });
  return stampConfigWriteMetadata(
    applyUnsetPathsForWrite(topology.nextConfig, unsetPaths),
    undefined,
    snapshot.parsed,
  );
}

async function planConfigRepair(
  snapshot: ConfigFileSnapshot,
  options: {
    pluginContracts: boolean;
    backupDiscovery?: true;
    reportValidationFailure?: true;
    onValidationFailure?: (issues: ConfigValidationIssue[]) => void;
    env?: NodeJS.ProcessEnv;
    preserveImplicitPrimary?: boolean;
  },
  additionalMigration?: { config: OpenClawConfig; changes: string[]; pendingStateMigration?: true },
): Promise<AutomaticConfigRepairPlan | null> {
  if (!canPlanAutomaticConfigRepair(snapshot)) {
    return null;
  }
  return withUninspectedPluginWarningScope(() =>
    planConfigRepairWithinWarningScope(snapshot, options, additionalMigration),
  );
}

async function planConfigRepairWithinWarningScope(
  snapshot: ConfigFileSnapshot,
  {
    pluginContracts,
    backupDiscovery,
    reportValidationFailure,
    onValidationFailure,
    env = process.env,
    preserveImplicitPrimary = true,
  }: {
    pluginContracts: boolean;
    backupDiscovery?: true;
    reportValidationFailure?: true;
    onValidationFailure?: (issues: ConfigValidationIssue[]) => void;
    env?: NodeJS.ProcessEnv;
    preserveImplicitPrimary?: boolean;
  },
  additionalMigration?: { config: OpenClawConfig; changes: string[]; pendingStateMigration?: true },
): Promise<AutomaticConfigRepairPlan | null> {
  const deferredPluginMigrations = getDeferredPluginMigrationConfigFacts(snapshot.sourceConfig);
  const withPluginContracts = <T>(run: () => T): T =>
    deferredPluginMigrations
      ? withDeferredPluginDoctorMigrations(
          deferredPluginMigrations.map((pending) => pending.pluginId),
          run,
        )
      : run();
  const migrationSource = additionalMigration?.config ?? snapshot.sourceConfig;
  const contracts = pluginContracts
    ? await readPluginDoctorContracts({
        config: migrationSource,
        env,
        surface: "configRepair",
        deferredPluginMigrations,
      })
    : undefined;
  const migration = withPluginContracts(() =>
    applyLegacyDoctorMigrations(migrationSource, {
      sourceConfigBeforeMigrations: snapshot.sourceConfigBeforeMigrations,
      context: {
        authoredRaw: snapshot.parsed,
        resolvedRaw: snapshot.sourceConfig,
        preserveImplicitPrimary,
      },
      ...(contracts ? { pluginCompatibility: contracts } : { pluginContracts: false as const }),
      env,
    }),
  );
  const migrated = preserveDeferredPluginMigrationConfig({
    sourceConfig: snapshot.sourceConfig,
    nextConfig: migration.next ?? migrationSource,
    pending: deferredPluginMigrations ?? [],
  });
  const normalized = inheritLegacyDefaultAgentId(migration.next ?? migrationSource, migrated);
  const primary =
    pluginContracts && preserveImplicitPrimary
      ? await preserveImplicitOpenAIPrimary(normalized, { env })
      : { config: normalized, changes: [] };
  const googleAdaptive = pluginContracts
    ? await repairGoogleAdaptiveConfig(primary.config, { env })
    : { config: primary.config, changes: [] };
  const config = backupDiscovery
    ? tryProjectRetiredHeartbeatConfig(googleAdaptive.config)
    : googleAdaptive.config;
  if (!config) {
    return null;
  }
  if (
    !additionalMigration?.pendingStateMigration &&
    !migration.warnings?.length &&
    isDeepStrictEqual(config, snapshot.sourceConfig)
  ) {
    return null;
  }
  if (containsConfigIncludeDirective(snapshot.parsed) && !canRepairMainConfig(snapshot, config)) {
    return null;
  }
  copyConfigResolutionFactsThroughRewrite(snapshot.sourceConfig, config);
  const { writeConfig, validation } = await withPluginContracts(async () => {
    const authoredConfig = contracts
      ? restoreDoctorConfigReferences(
          contracts,
          config,
          prepareDoctorConfigReferenceSource(snapshot),
        )
      : config;
    const validationConfig = omitDeferredPluginMigrationConfig(config, deferredPluginMigrations);
    const validated = pluginContracts
      ? validateConfigObjectWithPlugins(
          await prepareAutomaticConfigRepairWrite(snapshot, authoredConfig, env),
          {
            deferredPluginMigrations,
          },
        )
      : { ...validateConfigObjectRaw(validationConfig), warnings: snapshot.warnings };
    const issues = (
      await (pluginContracts ? findDoctorLegacyConfigIssues : findLegacyConfigIssues)(
        validationConfig,
        validationConfig,
      )
    ).filter(
      (issue) =>
        !issue.reviewOnly &&
        (preserveImplicitPrimary ||
          issue.path !== UTILITY_MODEL_SEPARATION_LEGACY_ISSUE.path ||
          issue.message !== UTILITY_MODEL_SEPARATION_LEGACY_ISSUE.message),
    );
    if ((reportValidationFailure || onValidationFailure) && (!validated.ok || issues.length > 0)) {
      const failures = dedupeByKey(
        [...(!validated.ok ? validated.issues : []), ...issues],
        (issue) => JSON.stringify([issue.path, issue.message]),
      );
      if (reportValidationFailure) {
        throw createConfigValidationFailedError(failures);
      }
      onValidationFailure?.(failures);
    }
    return {
      writeConfig: authoredConfig,
      validation: validated.ok && issues.length === 0 ? validated : null,
    };
  });
  if (!validation) {
    return null;
  }
  const runtimeConfig = deferredPluginMigrations?.length ? validation.config : config;
  copyConfigResolutionFactsThroughRewrite(snapshot.sourceConfig, runtimeConfig);
  setDeferredPluginMigrationConfigFacts(config, deferredPluginMigrations);
  return {
    config,
    writeConfig,
    ...(googleAdaptive.changes.length > 0 ? { googleAdaptiveConfigMigrated: true } : {}),
    ...(env ? { env } : {}),
    changes: [
      ...(additionalMigration?.changes ?? []),
      ...migration.changes,
      ...primary.changes,
      ...googleAdaptive.changes,
    ],
    snapshot: {
      ...snapshot,
      sourceConfig: config,
      resolved: config,
      runtimeConfig,
      config: runtimeConfig,
      warnings: [
        ...validation.warnings,
        ...(migration.warnings ?? []).map((message) => ({ path: "", message })),
      ],
      valid: true,
      issues: [],
      legacyIssues: [],
    },
  };
}

export async function planAutomaticConfigRepair(
  snapshot: ConfigFileSnapshot,
  additionalMigration?: { config: OpenClawConfig; changes: string[]; pendingStateMigration?: true },
  env: NodeJS.ProcessEnv = process.env,
  startupState?: { stateAppVersion?: string },
  onValidationFailure?: (issues: ConfigValidationIssue[]) => void,
): Promise<AutomaticConfigRepairPlan | null> {
  const startupStateAppVersion = startupState?.stateAppVersion;
  const preserveImplicitPrimary =
    !startupState ||
    isImplicitPrimaryEraConfig(snapshot.sourceConfig, startupStateAppVersion ?? null);
  const plan = await withArtifactPreservingStateReads(
    () =>
      planConfigRepair(
        snapshot,
        { pluginContracts: true, env, preserveImplicitPrimary, onValidationFailure },
        additionalMigration,
      ),
    { agentDatabases: true },
  );
  if (
    plan &&
    startupStateAppVersion &&
    snapshot.sourceConfig.meta?.lastTouchedVersion === undefined &&
    listAgentIds(plan.config).some(
      (agentId) =>
        !resolveAgentEffectiveModelPrimary(snapshot.sourceConfig, agentId) &&
        resolveAgentEffectiveModelPrimary(plan.config, agentId),
    )
  ) {
    plan.changes.push(
      `The unstamped config's shared state was last written by OpenClaw ${startupStateAppVersion}; change the preserved model with ${formatRecoveryCommand("openclaw models set <provider/model>", env)}.`,
    );
  }
  return plan;
}

export async function projectAutomaticConfigRepair(
  snapshot: ConfigFileSnapshot,
  additionalMigration: { config: OpenClawConfig; changes: string[]; pendingStateMigration?: true },
  { pluginContracts }: { pluginContracts: boolean },
): Promise<OpenClawConfig | undefined> {
  return (
    await planConfigRepair(
      snapshot,
      { pluginContracts, reportValidationFailure: true },
      additionalMigration,
    )
  )?.config;
}

export async function resolveLegacyConfigSnapshotForBackup(snapshot: ConfigFileSnapshot) {
  return snapshot.valid
    ? snapshot
    : (await planConfigRepair(snapshot, { pluginContracts: false, backupDiscovery: true }))
        ?.snapshot;
}

export async function commitAutomaticConfigRepair(
  plan: AutomaticConfigRepairPlan,
  snapshot: ConfigFileSnapshot,
  beforeWrite?: (snapshot: ConfigFileSnapshot) => Promise<void>,
): Promise<void> {
  if (!beforeWrite && isDeepStrictEqual(plan.config, snapshot.sourceConfig)) {
    return;
  }
  await transformConfigFile({
    baseHash: resolveConfigSnapshotHash(snapshot) ?? undefined,
    transform: async (_current, { snapshot: currentSnapshot }) => {
      await beforeWrite?.(currentSnapshot);
      const { repairLegacyCronOwnersBeforeConfigWrite } = await import("../cron/legacy-owner.js");
      const changes = await repairLegacyCronOwnersBeforeConfigWrite({
        snapshot: currentSnapshot,
        nextConfig: plan.writeConfig,
      });
      if (plan.googleAdaptiveConfigMigrated) {
        const { maybeRepairCodexSessionRoutes } = await import("./codex-route-session-repair.js");
        const sessionRepair = await maybeRepairCodexSessionRoutes({
          cfg: plan.config,
          preMigrationCfg: currentSnapshot.sourceConfig,
          env: plan.env,
          shouldRepair: true,
          googleAdaptiveInheritedOnly: true,
        });
        changes.push(...sessionRepair.changes);
      }
      if (changes.length > 0) {
        const { note } = await import("../../../../packages/terminal-core/src/note.js");
        note(changes.join("\n"), "Doctor changes");
      }
      return {
        nextConfig: plan.writeConfig,
      };
    },
    afterWrite: { mode: "none", reason: "automatic migration" },
    writeOptions: {
      expectedConfigPath: snapshot.path,
      auditOrigin: "doctor",
      allowConfigSizeDrop: true,
      deferredPluginMigrations: getDeferredPluginMigrationConfigFacts(snapshot.sourceConfig),
      skipOutputLogs: true,
      skipRuntimeSnapshotRefresh: true,
      persistCanonicalAgentRoster: true,
    },
  });
}

export async function repairNodeStartupConfig(
  snapshot: ConfigFileSnapshot,
): Promise<AutomaticConfigRepairPlan | null> {
  if (
    snapshot.sourceConfig.gateway?.mode === "local" ||
    containsConfigIncludeDirective(snapshot.parsed) ||
    resolveIsConfigReadOnly() ||
    configRepairMountRefusal(snapshot.path) ||
    resolveFutureConfigActionBlock({ action: "normalize legacy config", snapshot })
  ) {
    return null;
  }
  // Startup policy without writer evidence: never pin a model the user did not choose.
  const plan = await planAutomaticConfigRepair(snapshot, undefined, undefined, {});
  if (plan) {
    await commitAutomaticConfigRepair(plan, snapshot);
  }
  return plan;
}
