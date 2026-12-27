import { isDeepStrictEqual } from "node:util";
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
import { canRepairMainConfig } from "../../../config/include-write-boundary.js";
import { stampConfigWriteMetadata } from "../../../config/io.meta.js";
import { containsConfigIncludeDirective } from "../../../config/io.read-helpers.js";
import { createConfigValidationFailedError } from "../../../config/io.write-errors.js";
import { prepareConfigWriteTopology } from "../../../config/io.write-topology.js";
import { inheritLegacyDefaultAgentId } from "../../../config/legacy.default-agent-owner.js";
import { findLegacyConfigIssues } from "../../../config/legacy.js";
import { findLegacyConfigRuleIssues } from "../../../config/legacy.shared.js";
import { copyConfigResolutionFactsThroughRewrite } from "../../../config/resolution-facts.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../../../config/types.js";
import {
  validateConfigObjectRaw,
  validateConfigObjectWithPlugins,
} from "../../../config/validation.js";
import { preparePluginDoctorContractModules } from "../../../plugins/doctor-contract-preparation.js";
import { withDeferredPluginDoctorMigrations } from "../../../plugins/doctor-contract-registry.js";
import { dedupeByKey } from "../../../shared/dedupe-by-key.js";
import { tryProjectRetiredHeartbeatConfig } from "../../doctor-heartbeat-legacy.js";
import {
  prepareDoctorConfigReferenceSource,
  restoreDoctorConfigEnvRefs,
} from "./config-flow-steps.js";
import { applyLegacyDoctorMigrations } from "./legacy-config-compat.js";
import { findDoctorLegacyConfigIssues } from "./legacy-config-issues.js";
import { LEGACY_TALK_VOICE_CALL_INHERITANCE } from "./legacy-talk-config-normalizer.js";
import { findRetiredConfigUpgradeRequirement } from "./retired-config-formats.js";

type AutomaticConfigRepairPlan = {
  config: OpenClawConfig;
  snapshot: ConfigFileSnapshot;
  changes: string[];
  writeConfig: OpenClawConfig;
};

const voiceCallIds = ["voice-call", "@openclaw/voice-call"];

function needsCoreRepair(snapshot: ConfigFileSnapshot): boolean {
  return (
    !snapshot.valid ||
    findLegacyConfigRuleIssues(
      snapshot.sourceConfig,
      LEGACY_TALK_VOICE_CALL_INHERITANCE.legacyRules ?? [],
      snapshot.parsed,
    ).length > 0
  );
}

export function canPlanAutomaticConfigRepair(
  snapshot: ConfigFileSnapshot,
  pendingStateMigration = false,
): boolean {
  return (
    snapshot.exists &&
    snapshot.raw !== null &&
    !findRetiredConfigUpgradeRequirement(
      snapshot.sourceConfigBeforeMigrations ?? snapshot.sourceConfig,
    ) &&
    ((snapshot.includedPaths?.length ?? 0) === 0 ||
      containsConfigIncludeDirective(snapshot.parsed)) &&
    (pendingStateMigration ||
      needsCoreRepair(snapshot) ||
      voiceCallIds.some((id) => snapshot.sourceConfig.plugins?.entries?.[id]?.config))
  );
}

async function prepareAutomaticConfigRepairWrite(
  snapshot: ConfigFileSnapshot,
  config: OpenClawConfig,
) {
  const unsetPaths = resolveManagedUnsetPathsForWrite(undefined);
  const topology = await prepareConfigWriteTopology({
    snapshot,
    nextConfig: config,
    options: { persistCanonicalAgentRoster: true },
    unsetPaths,
    env: process.env,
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
  }: {
    pluginContracts: boolean;
    backupDiscovery?: true;
    reportValidationFailure?: true;
  },
  additionalMigration?: { config: OpenClawConfig; changes: string[]; pendingStateMigration?: true },
): Promise<AutomaticConfigRepairPlan | null> {
  if (!canPlanAutomaticConfigRepair(snapshot, additionalMigration?.pendingStateMigration)) {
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
  if (pluginContracts) {
    await withPluginContracts(() =>
      preparePluginDoctorContractModules({ config: migrationSource, surfaces: ["configRepair"] }),
    );
  }
  // Valid Voice Call configs can still contain retired speaker fields. Never admit a
  // write for review-only, unavailable or deferred plugin contracts.
  if (!additionalMigration?.pendingStateMigration && !needsCoreRepair(snapshot)) {
    const repairable =
      pluginContracts &&
      withPluginContracts(() =>
        findDoctorLegacyConfigIssues(migrationSource, snapshot.parsed).some(
          (issue) =>
            !issue.reviewOnly &&
            voiceCallIds.some((id) => issue.path === `plugins.entries.${id}.config`),
        ),
      );
    if (!repairable) {
      return null;
    }
  }
  const migration = withPluginContracts(() =>
    applyLegacyDoctorMigrations(migrationSource, {
      sourceConfigBeforeMigrations: snapshot.sourceConfigBeforeMigrations,
      context: { authoredRaw: snapshot.parsed, resolvedRaw: snapshot.sourceConfig },
      pluginContracts,
    }),
  );
  const migrated = preserveDeferredPluginMigrationConfig({
    sourceConfig: snapshot.sourceConfig,
    nextConfig: migration.next ?? migrationSource,
    pending: deferredPluginMigrations ?? [],
  });
  const normalized = inheritLegacyDefaultAgentId(migration.next ?? migrationSource, migrated);
  // Backup discovers owners before durable heartbeat retirement; its view must
  // never become the writable repair or replace the captured original bytes.
  const config = backupDiscovery ? tryProjectRetiredHeartbeatConfig(normalized) : normalized;
  if (!config) {
    return null;
  }
  if (
    !additionalMigration?.pendingStateMigration &&
    isDeepStrictEqual(config, snapshot.sourceConfig)
  ) {
    return null;
  }
  if (containsConfigIncludeDirective(snapshot.parsed) && !canRepairMainConfig(snapshot, config)) {
    return null;
  }
  // Migration rebuilds the source object; retain only facts whose values survived.
  copyConfigResolutionFactsThroughRewrite(snapshot.sourceConfig, config);
  // Validate, verify, and commit one authored candidate; resolving a moved escaped
  // reference again would make successful repairs look like unexpected config drift.
  // Core-only selection must not resolve plugin migration contracts before state admission.
  const { writeConfig, validation } = await withPluginContracts(async () => {
    const authoredConfig = pluginContracts
      ? restoreDoctorConfigEnvRefs(config, prepareDoctorConfigReferenceSource(snapshot))
      : config;
    const validationConfig = omitDeferredPluginMigrationConfig(config, deferredPluginMigrations);
    const validated = pluginContracts
      ? validateConfigObjectWithPlugins(
          await prepareAutomaticConfigRepairWrite(snapshot, authoredConfig),
          {
            deferredPluginMigrations,
          },
        )
      : { ...validateConfigObjectRaw(validationConfig), warnings: snapshot.warnings };
    const issues = (pluginContracts ? findDoctorLegacyConfigIssues : findLegacyConfigIssues)(
      validationConfig,
      validationConfig,
    ).filter((issue) => !issue.reviewOnly);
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
    changes: [
      ...(additionalMigration?.changes ?? []),
      ...migration.changes,
      ...(migration.warnings ?? []),
    ],
    snapshot: {
      ...snapshot,
      sourceConfig: config,
      resolved: config,
      runtimeConfig,
      config: runtimeConfig,
      warnings: validation.warnings,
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
): Promise<AutomaticConfigRepairPlan | null> {
  return planConfigRepair(snapshot, { pluginContracts: true }, additionalMigration);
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
): Promise<void> {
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
