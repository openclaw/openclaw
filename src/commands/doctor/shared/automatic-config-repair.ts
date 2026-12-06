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
import { isImplicitPrimaryEraConfig } from "../../../config/implicit-primary-era.js";
import { stampConfigWriteMetadata } from "../../../config/io.meta.js";
import { containsConfigIncludeDirective } from "../../../config/io.read-helpers.js";
import { createConfigValidationFailedError } from "../../../config/io.write-errors.js";
import { prepareConfigWriteTopology } from "../../../config/io.write-topology.js";
import { inheritLegacyDefaultAgentId } from "../../../config/legacy.default-agent-owner.js";
import { findLegacyConfigIssues } from "../../../config/legacy.js";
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
import { preserveImplicitOpenAIPrimary } from "./implicit-openai-primary.js";
import { applyLegacyDoctorMigrations } from "./legacy-config-compat.js";
import { findDoctorLegacyConfigIssues } from "./legacy-config-issues.js";
import { UTILITY_MODEL_SEPARATION_LEGACY_ISSUE } from "./legacy-config-migrations.runtime.models.js";
import { findRetiredConfigUpgradeRequirement } from "./retired-config-formats.js";

export type AutomaticConfigRepairPlan = {
  config: OpenClawConfig;
  snapshot: ConfigFileSnapshot;
  changes: string[];
  writeConfig: OpenClawConfig;
};

export function canPlanAutomaticConfigRepair(snapshot: ConfigFileSnapshot): boolean {
  return (
    snapshot.exists &&
    snapshot.raw !== null &&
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
  }: {
    pluginContracts: boolean;
    backupDiscovery?: true;
    reportValidationFailure?: true;
    env?: NodeJS.ProcessEnv;
    preserveImplicitPrimary?: boolean;
  },
  additionalMigration?: { config: OpenClawConfig; changes: string[]; pendingStateMigration?: true },
): Promise<AutomaticConfigRepairPlan | null> {
  if (!canPlanAutomaticConfigRepair(snapshot)) {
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
  // Backup discovers owners before durable heartbeat retirement; its view must
  // never become the writable repair or replace the captured original bytes.
  const config = backupDiscovery
    ? tryProjectRetiredHeartbeatConfig(primary.config)
    : primary.config;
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
  // Migration rebuilds the source object; retain only facts whose values survived.
  copyConfigResolutionFactsThroughRewrite(snapshot.sourceConfig, config);
  // Validate, verify, and commit one authored candidate; resolving a moved escaped
  // reference again would make successful repairs look like unexpected config drift.
  // Core-only selection must not resolve plugin migration contracts before state admission.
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
        // A skipped preservation step must not block independent startup repairs.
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
    changes: [...(additionalMigration?.changes ?? []), ...migration.changes, ...primary.changes],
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

/** Admits only complete, deterministic single-file legacy migrations. */
export async function planAutomaticConfigRepair(
  snapshot: ConfigFileSnapshot,
  additionalMigration?: { config: OpenClawConfig; changes: string[]; pendingStateMigration?: true },
  env: NodeJS.ProcessEnv = process.env,
  startupState?: { stateAppVersion?: string },
): Promise<AutomaticConfigRepairPlan | null> {
  const startupStateAppVersion = startupState?.stateAppVersion;
  const preserveImplicitPrimary =
    !startupState ||
    isImplicitPrimaryEraConfig(snapshot.sourceConfig, startupStateAppVersion ?? null);
  const plan = await withArtifactPreservingStateReads(
    () =>
      planConfigRepair(
        snapshot,
        { pluginContracts: true, env, preserveImplicitPrimary },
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

/** Core-only admission can inspect a candidate without obtaining a writable repair plan. */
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

/**
 * Backup inventory and restore overlap checks need legacy roots without changing state.
 * Full plugin-contract validation belongs to Doctor's repair plan.
 */
export async function resolveLegacyConfigSnapshotForBackup(snapshot: ConfigFileSnapshot) {
  return snapshot.valid
    ? snapshot
    : (await planConfigRepair(snapshot, { pluginContracts: false, backupDiscovery: true }))
        ?.snapshot;
}

/** Commits a planned repair against the exact snapshot admitted by its caller. */
export async function commitAutomaticConfigRepair(
  plan: AutomaticConfigRepairPlan,
  snapshot: ConfigFileSnapshot,
  beforeWrite?: (snapshot: ConfigFileSnapshot) => Promise<void>,
  assertBeforePublish?: () => void,
): Promise<void> {
  if (
    !beforeWrite &&
    !assertBeforePublish &&
    isDeepStrictEqual(plan.config, snapshot.sourceConfig)
  ) {
    return;
  }
  await transformConfigFile({
    baseHash: resolveConfigSnapshotHash(snapshot) ?? undefined,
    // Preflight can commit before the later Doctor health write. Preserve moved
    // references here, under the same snapshot/hash and read-time environment.
    transform: async (_current, { snapshot: currentSnapshot }) => {
      await beforeWrite?.(currentSnapshot);
      const { repairLegacyCronOwnersBeforeConfigWrite } = await import("../cron/legacy-owner.js");
      const changes = await repairLegacyCronOwnersBeforeConfigWrite({
        snapshot: currentSnapshot,
        nextConfig: plan.writeConfig,
      });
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
      assertBeforePublish,
      // Writes no longer read the migration ledger. Carry the admitted pending
      // facts so a deferred plugin's legacy settings stay preserved, not rejected.
      deferredPluginMigrations: getDeferredPluginMigrationConfigFacts(snapshot.sourceConfig),
      skipOutputLogs: true,
      skipRuntimeSnapshotRefresh: true,
      // Doctor retired legacy markers; persist their canonical owners in this write.
      // Planning above validates the same writer topology preparation.
      persistCanonicalAgentRoster: true,
    },
  });
}
