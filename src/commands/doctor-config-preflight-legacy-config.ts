import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { note } from "../../packages/terminal-core/src/note.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { formatRecoveryCommand } from "../cli/command-format.js";
import { formatUnparseableConfigNextSteps } from "../cli/config-recovery-hints.js";
import {
  getDeferredPluginMigrationConfigFacts,
  preserveDeferredPluginMigrationConfig,
} from "../config/deferred-plugin-migration-config.js";
import { resolveFutureConfigActionBlock } from "../config/future-version-guard.js";
import {
  createConfigIoContext,
  type ConfigRecoveryCandidateTransform,
} from "../config/io.context.js";
import { createInvalidConfigError } from "../config/io.invalid-config.js";
import {
  createConfigIO,
  parseConfigJson5,
  recoverConfigFromJsonRootSuffix,
  type ConfigSnapshotReadMeasure,
} from "../config/io.js";
import { recoverConfigFromLastKnownGoodCore } from "../config/io.observe-recovery.js";
import { coerceConfig } from "../config/io.read-helpers.js";
import { prepareConfigRecoveryFromContext } from "../config/io.snapshot.js";
import { findLegacyConfigRuleIssues } from "../config/legacy.shared.js";
import { resolveCanonicalConfigPath, resolveIsConfigReadOnly } from "../config/paths.js";
import type { ConfigFileSnapshot } from "../config/types.js";
import { resolveCronJobsStorePathFromConfig } from "../cron/store/paths.js";
import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import { isTruthyEnvValue } from "../infra/env.js";
import { listRetiredCronStateFiles } from "../infra/state-migrations.retired-cron-files.js";
import { assertNoRetiredStateFiles } from "../infra/state-migrations.retired-files.js";
import { readPluginDoctorContracts } from "../plugins/doctor-contract-registry.js";
import type { ConfigPreflightSnapshotRead } from "./config-preflight-snapshot.js";
import type { planAutomaticConfigRepair } from "./doctor/shared/automatic-config-repair.js";
import { classifyOtelGrpcMigrationOwnership } from "./doctor/shared/include-migration-ownership.js";
import { applyLegacyDoctorMigrations } from "./doctor/shared/legacy-config-compat.js";
import { LEGACY_PLUGIN_PROMPT_PERMISSION } from "./doctor/shared/legacy-config-migrations.plugin-prompts.js";
import { findRetiredConfigUpgradeRequirement } from "./doctor/shared/retired-config-formats.js";

const transformDoctorRecoveryCandidate: ConfigRecoveryCandidateTransform = async (params) => {
  const ownership = classifyOtelGrpcMigrationOwnership({
    snapshot: { path: params.configPath, includeProvenance: params.includeProvenance },
    authoredConfig: params.candidate.parsed,
    resolvedConfig: params.resolvedConfig,
  });
  if (ownership && ownership.kind !== "direct") {
    throw createInvalidConfigError(
      params.configPath,
      ownership.kind === "resolved-only"
        ? "candidate migration cannot persist an env-resolved diagnostics.otel.protocol repair"
        : "candidate migration requires an include-owned diagnostics.otel.protocol repair",
    );
  }
  const contracts = await readPluginDoctorContracts({
    config: coerceConfig(params.resolvedConfig),
    surface: "configRepair",
    deferredPluginMigrations: params.deferredPluginMigrations,
  });
  const migration = applyLegacyDoctorMigrations(params.candidate.parsed, {
    sourceConfigBeforeMigrations: params.resolvedConfig,
    pluginCompatibility: contracts,
    context: {
      authoredRaw: params.candidate.parsed,
      resolvedRaw: params.resolvedConfig,
    },
  });
  return migration.next
    ? preserveDeferredPluginMigrationConfig({
        sourceConfig: params.candidate.parsed,
        nextConfig: migration.next,
        pending: params.deferredPluginMigrations,
      })
    : params.candidate.parsed;
};

export async function migrateLegacyDoctorConfig(params: {
  enabled: boolean;
  measure: ConfigSnapshotReadMeasure;
}): Promise<boolean> {
  if (!params.enabled || resolveIsConfigReadOnly(process.env)) {
    return false;
  }
  const changes = await params.measure("legacy-config-migration", maybeMigrateLegacyConfig);
  if (changes.length > 0) {
    note(changes.map((entry) => `- ${entry}`).join("\n"), "Doctor changes");
  }
  return changes.length > 0;
}

async function planDoctorConfigRecovery(snapshot: ConfigFileSnapshot, env: NodeJS.ProcessEnv) {
  if (
    !snapshot.valid ||
    resolveFutureConfigActionBlock({ action: "recover config", snapshot, env }) ||
    (!snapshot.exists && isTruthyEnvValue(env.OPENCLAW_UPDATE_IN_PROGRESS))
  ) {
    return { recovery: null };
  }
  let skippedBackup: { path: string; reason: string } | undefined;
  const recovery = await prepareConfigRecoveryFromContext(
    createConfigIoContext(
      {
        configPath: snapshot.path,
        env,
        deferredPluginMigrations: getDeferredPluginMigrationConfigFacts(snapshot.sourceConfig),
      },
      transformDoctorRecoveryCandidate,
    ),
    snapshot,
    "doctor-repair",
    snapshot.exists
      ? undefined
      : (candidate, backupPath) => {
          const config = candidate.config ?? coerceConfig(candidate.parsed);
          const versionBlock = resolveFutureConfigActionBlock({
            action: "recover config",
            config,
            env,
          });
          const reason =
            versionBlock?.message ??
            (Object.values(resolveDatabaseFamilyEngines(config)).includes("postgres")
              ? "The backup selects PostgreSQL."
              : undefined);
          if (reason) {
            skippedBackup ??= { path: backupPath, reason };
            return false;
          }
          return true;
        },
  );
  return { recovery, skippedBackup };
}

export async function hasDoctorConfigRecoveryWork(
  snapshot: ConfigFileSnapshot,
  env = process.env,
): Promise<boolean> {
  const { recovery } = await planDoctorConfigRecovery(snapshot, env);
  return recovery !== null;
}

export async function prepareDoctorConfigRecovery(params: {
  enabled: boolean;
  databaseAccess?: "none";
  stateMigrationsRequested: boolean;
  snapshotRead: ConfigPreflightSnapshotRead;
  planRepair: (snapshot: ConfigFileSnapshot) => ReturnType<typeof planAutomaticConfigRepair>;
  readSnapshot: () => Promise<ConfigPreflightSnapshotRead>;
}) {
  let snapshotRead = params.snapshotRead;
  let snapshot = snapshotRead.snapshot;
  const assertSupportedConfig = (config: unknown) => {
    const retired = findRetiredConfigUpgradeRequirement(config);
    if (retired) {
      throw new Error(`${retired.message} ${retired.nextAction}`);
    }
  };
  assertSupportedConfig(snapshot.sourceConfigBeforeMigrations ?? snapshot.sourceConfig);
  const sourceConfig = snapshot.sourceConfigBeforeMigrations ?? snapshot.sourceConfig;
  if (
    params.enabled &&
    !params.stateMigrationsRequested &&
    typeof asOptionalRecord(sourceConfig?.cron)?.store === "string"
  ) {
    assertNoRetiredStateFiles(
      "Cron state (state migration is disabled)",
      await listRetiredCronStateFiles(resolveCronJobsStorePathFromConfig(sourceConfig ?? {})),
    );
  }
  let activeConfigRepair: Awaited<ReturnType<typeof planAutomaticConfigRepair>> = null;
  const recoveryEnabled =
    params.enabled && !resolveFutureConfigActionBlock({ action: "recover config", snapshot });
  const missing = !snapshot.exists;
  if (params.enabled && params.databaseAccess !== "none") {
    const { recovery, skippedBackup } = await planDoctorConfigRecovery(snapshot, process.env);
    if (recovery) {
      await recovery.apply();
      if (missing) {
        const command = formatRecoveryCommand("openclaw reset --scope config");
        note(
          terminalText`The config file was missing and was recovered from ${recovery.backupPath}. Recent changes may be missing from this copy. To start over, run ${command}.`,
          "Config",
        );
      }
      snapshotRead = await params.readSnapshot();
      snapshot = snapshotRead.snapshot;
    } else if (skippedBackup) {
      const command = formatRecoveryCommand("openclaw doctor --fix");
      note(
        terminalText`The config file is missing. Doctor skipped ${skippedBackup.path}. ${skippedBackup.reason} To recover manually, copy the verified backup to ${snapshot.path}, then run ${command} with a compatible OpenClaw version and database setup.`,
        "Config",
      );
    }
  }
  if (recoveryEnabled && snapshot.exists && !snapshot.valid) {
    activeConfigRepair =
      typeof snapshot.raw === "string" && parseConfigJson5(snapshot.raw).ok
        ? await params.planRepair(snapshot)
        : null;
    if (
      !activeConfigRepair &&
      findLegacyConfigRuleIssues(sourceConfig, LEGACY_PLUGIN_PROMPT_PERMISSION.legacyRules ?? [])
        .length > 0
    ) {
      return { snapshotRead, activeConfigRepair };
    }
    let configRepaired = false;
    const recoverPrefix =
      params.databaseAccess === "none"
        ? createConfigIO({
            configPath: snapshot.path,
            observe: false,
            pluginValidation: "core-only",
          }).recoverConfigFromJsonRootSuffix
        : recoverConfigFromJsonRootSuffix;
    if (!activeConfigRepair && (await recoverPrefix(snapshot, assertSupportedConfig))) {
      note("Removed non-JSON prefix from openclaw.json.", "Config");
      configRepaired = true;
    } else if (!activeConfigRepair && params.databaseAccess !== "none") {
      const context = createConfigIoContext(
        {
          configPath: snapshot.path,
          deferredPluginMigrations: getDeferredPluginMigrationConfigFacts(snapshot.sourceConfig),
        },
        transformDoctorRecoveryCandidate,
      );
      if (
        await recoverConfigFromLastKnownGoodCore({
          snapshot,
          reason: "doctor-invalid-config",
          deps: context.deps,
          prepareCandidate: context.prepareRecoveryBackupCandidateAsync,
        })
      ) {
        note(
          "Restored openclaw.json from last-known-good; original saved as .clobbered.*.",
          "Config",
        );
        configRepaired = true;
      }
    }
    if (configRepaired) {
      snapshotRead = await params.readSnapshot();
      snapshot = snapshotRead.snapshot;
    }
    if (
      params.databaseAccess !== "none" &&
      !snapshot.valid &&
      typeof snapshot.raw === "string" &&
      !parseConfigJson5(snapshot.raw).ok
    ) {
      throw new Error(
        `Config at ${snapshot.path} is not parseable and cannot be repaired automatically. The file remains unchanged. ${formatUnparseableConfigNextSteps(snapshot.path, true)}`,
      );
    }
  }
  return { snapshotRead, activeConfigRepair };
}

const legacyConfigFileDir = (env: NodeJS.ProcessEnv) =>
  env.OPENCLAW_STATE_DIR?.trim() || env.OPENCLAW_HOME?.trim() || env.OPENCLAW_CONFIG_PATH?.trim()
    ? undefined
    : path.dirname(resolveCanonicalConfigPath(env));

export async function hasPendingLegacyDoctorConfigFile(env: NodeJS.ProcessEnv): Promise<boolean> {
  const dir = legacyConfigFileDir(env);
  if (!dir) {
    return false;
  }
  const { hasPendingLegacyConfigFileRename } =
    await import("../infra/state-migrations.state-dir.js");
  return hasPendingLegacyConfigFileRename(dir);
}

async function maybeMigrateLegacyConfig(): Promise<string[]> {
  const dir = legacyConfigFileDir(process.env);
  if (!dir) {
    return [];
  }
  const { renameLegacyConfigFile } = await import("../infra/state-migrations.state-dir.js");
  return renameLegacyConfigFile(dir);
}
