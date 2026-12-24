import { isDeepStrictEqual } from "node:util";
import { listAgentIds, resolveAgentEffectiveModelPrimary } from "../../../agents/agent-scope.js";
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
import type { ConfigFileSnapshot, OpenClawConfig } from "../../../config/types.js";
import {
  validateConfigObjectRaw,
  validateConfigObjectWithPlugins,
} from "../../../config/validation.js";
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
import { applyLegacyDoctorMigrations } from "./legacy-config-compat.js";
import { findDoctorLegacyConfigIssues } from "./legacy-config-issues.js";
import { UTILITY_MODEL_SEPARATION_LEGACY_ISSUE } from "./legacy-config-migrations.runtime.models.js";
import { findRetiredConfigUpgradeRequirement } from "./retired-config-formats.js";
import {
  webFetchRepairRefusal,
  preserveLegacyWebFetchProvider,
} from "./web-fetch-provider-repair.js";

export type AutomaticConfigRepairPlan = {
  config: OpenClawConfig;
  snapshot: ConfigFileSnapshot;
  changes: string[];
  writeConfig: OpenClawConfig;
  googleAdaptiveConfigMigrated?: boolean;
  lastTouchedVersionOverride?: string;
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
    ) &&
    (snapshot.includedPaths?.length ?? 0) === 0 &&
    !containsConfigIncludeDirective(snapshot.parsed)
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
  {
    pluginContracts,
    backupDiscovery,
    reportValidationFailure,
    env = process.env,
    preserveImplicitPrimary = true,
    stateAppVersion,
    verifiedFreshFetchSource,
    onAdvisory,
  }: {
    pluginContracts: boolean;
    backupDiscovery?: true;
    reportValidationFailure?: true;
    env?: NodeJS.ProcessEnv;
    preserveImplicitPrimary?: boolean;
    stateAppVersion?: string | null;
    verifiedFreshFetchSource?: boolean;
    onAdvisory?: (message: string) => void;
  },
  additionalMigration?: { config: OpenClawConfig; changes: string[]; pendingStateMigration?: true },
): Promise<AutomaticConfigRepairPlan | null> {
  if (!canPlanAutomaticConfigRepair(snapshot)) {
    if (pluginContracts && onAdvisory && snapshot.valid && snapshot.includedPaths?.length) {
      const sourceEdit = await webFetchRepairRefusal(
        snapshot.sourceConfig,
        env,
        stateAppVersion,
        snapshot.authoredConfig ?? snapshot.parsed,
      );
      if (sourceEdit) {
        onAdvisory(sourceEdit);
      }
    }
    return null;
  }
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
  const fetch = pluginContracts
    ? await preserveLegacyWebFetchProvider(
        googleAdaptive.config,
        env,
        stateAppVersion,
        verifiedFreshFetchSource,
        snapshot.authoredConfig ?? snapshot.parsed,
      )
    : { config: googleAdaptive.config, changes: [], warnings: [] };
  for (const message of fetch.warnings ?? []) {
    onAdvisory?.(message);
  }
  const migrationWarnings = [
    ...(migration.warnings ?? []).map((message) => ({ path: "", message })),
    ...(onAdvisory ? [] : (fetch.warnings ?? [])).map((message) => ({
      path: "tools.web.fetch.provider",
      message,
    })),
  ];
  const config = backupDiscovery ? tryProjectRetiredHeartbeatConfig(fetch.config) : fetch.config;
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
    if (reportValidationFailure && (!validated.ok || issues.length > 0)) {
      throw createConfigValidationFailedError(
        dedupeByKey([...(!validated.ok ? validated.issues : []), ...issues], (issue) =>
          JSON.stringify([issue.path, issue.message]),
        ),
      );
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
    ...(fetch.lastTouchedVersionOverride
      ? { lastTouchedVersionOverride: fetch.lastTouchedVersionOverride }
      : {}),
    ...(googleAdaptive.changes.length > 0 ? { googleAdaptiveConfigMigrated: true } : {}),
    ...(env ? { env } : {}),
    changes: [
      ...(additionalMigration?.changes ?? []),
      ...migration.changes,
      ...primary.changes,
      ...googleAdaptive.changes,
      ...fetch.changes,
    ],
    snapshot: {
      ...snapshot,
      sourceConfig: config,
      resolved: config,
      runtimeConfig,
      config: runtimeConfig,
      warnings: [...validation.warnings, ...migrationWarnings],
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
  options?: {
    startupState?: {
      stateAppVersion?: string;
      targets?: readonly unknown[];
      legacySources?: boolean;
    };
    onAdvisory?: (message: string) => void;
  },
): Promise<AutomaticConfigRepairPlan | null> {
  const startupState = options?.startupState;
  const startupStateAppVersion = startupState?.stateAppVersion;
  const preserveImplicitPrimary =
    !startupState ||
    isImplicitPrimaryEraConfig(snapshot.sourceConfig, startupStateAppVersion ?? null);
  const plan = await withArtifactPreservingStateReads(
    () =>
      planConfigRepair(
        snapshot,
        {
          pluginContracts: true,
          env,
          preserveImplicitPrimary,
          onAdvisory: options?.onAdvisory,
          verifiedFreshFetchSource:
            snapshot.valid && startupState?.targets?.length === 0 && !startupState.legacySources,
          stateAppVersion: startupState ? (startupStateAppVersion ?? null) : undefined,
        },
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
      `The unstamped config's shared state was last written by OpenClaw ${startupStateAppVersion}; change the preserved model with openclaw models set <provider/model>.`,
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
      lastTouchedVersionOverride: plan.lastTouchedVersionOverride,
      auditOrigin: "doctor",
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
    resolveIsConfigReadOnly() ||
    configRepairMountRefusal(snapshot.path) ||
    resolveFutureConfigActionBlock({ action: "normalize legacy config", snapshot })
  ) {
    return null;
  }
  // Startup policy without writer evidence: never pin a model the user did not choose.
  const plan = await planAutomaticConfigRepair(snapshot, undefined, undefined, {
    startupState: {},
  });
  if (plan) {
    await commitAutomaticConfigRepair(plan, snapshot);
  }
  return plan;
}
