import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { measureGatewayBootstrapStep } from "../cli/startup-trace.js";
import type { DoctorStartupMigration } from "../commands/doctor-startup-migrations.js";
import type { LegacyConfigUpdatePlan } from "../commands/doctor/legacy-config-repair.js";
import type { AutomaticConfigRepairPlan } from "../commands/doctor/shared/automatic-config-repair.js";
import { createConfigIO, readConfigSnapshotBeforeEngineSelection } from "../config/io.factory.js";
import { hashConfigRaw } from "../config/io.read-helpers.js";
import { parseJsonWithJson5Fallback } from "../utils/parse-json-compat.js";
import { resolveIsConfigReadOnly, resolveStateDir } from "../config/paths.js";
import { shouldWarnOnTouchedVersion } from "../config/version.js";
import { resolveDatabaseEngineSelection } from "../infra/database-engine/config.js";
import { withDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { formatErrorMessage } from "../infra/errors.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import {
  formatSchemaMigrationFailure,
  SCHEMA_RECOVERY,
} from "../infra/schema-migration-diagnostics.js";
import { sqliteErrorCode } from "../infra/sqlite-error-diagnostics.js";
import type { LegacyStateDetection } from "../infra/state-migrations.types.js";
import { setUpdateDoctorConfigWriteIntentHandler } from "../infra/update-doctor-config-capture.js";
import type { UpdateDoctorConfigChange } from "../infra/update-doctor-config.js";
import { getUpdateRunAsync } from "../infra/update-run-reader.js";
import { updateRunStepsFromResultStep } from "../infra/update-run-step.js";
import { recordUpdateRunStepAsync } from "../infra/update-run-write.async.js";
import { resolveRuntimeServiceBuildId, resolveRuntimeServiceCommit, VERSION } from "../version.js";
import { readConfigMachineState } from "./config-machine-state.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";
import {
  discoverDatabases,
  expectedVersion,
  floorRaisingDatabases,
  isUpgradeRestorePath,
  outdatedDatabases,
  stateUpgradeRefusal,
  type DatabaseTarget,
} from "./state-upgrade-databases.js";
import {
  hasStartupLegacyStateSources,
  hasStartupSessionImportSources,
} from "./state-upgrade-legacy.js";
import {
  beginStateUpgradeRestore,
  pruneGenerations,
  publishStateUpgradeRestore,
  type StateUpgradeRecoveryCleanup,
  type StateUpgradeRestore,
} from "./state-upgrade-restore.js";

export type StateUpgradeResult =
  | { status: "current" | "upgraded" }
  | { status: "refused"; reason: string };

const CONVERGED_BUILD_KEY = "state.upgrade.convergedBuild";
let trialConvergence: { buildId: string; env: NodeJS.ProcessEnv } | undefined;

export async function recordCommittedTrialConvergence(): Promise<void> {
  const converged = trialConvergence;
  if (!converged) {
    return;
  }
  trialConvergence = undefined;
  const { writeConfigMachineStateAsync } = await import("./config-machine-state-async.js");
  await writeConfigMachineStateAsync(CONVERGED_BUILD_KEY, converged.buildId, {
    env: converged.env,
  });
}

function resolveStartupConfigChangeStepName(key: string): string {
  const configChange = { kind: "key", key };
  const identifier = hashConfigRaw(JSON.stringify(configChange)).slice(0, 16);
  return "doctor-config:gateway-startup:" + identifier;
}

function resolveStartupConfigValueHash(runId: string, value: unknown): string {
  const serialized = JSON.stringify(value) ?? "undefined";
  return hashConfigRaw(runId + ":" + serialized);
}

async function persistStartupConfigChangeSteps(params: {
  runId: string;
  env: NodeJS.ProcessEnv;
  inputConfig: unknown;
  outputJson: string;
  configPath: string;
  valuePath?: string;
  log: { warn: (message: string) => void };
}): Promise<void> {
  const inputConfig = params.inputConfig;
  if (!isRecord(inputConfig)) {
    return;
  }
  let outputConfig: unknown;
  try {
    outputConfig = JSON.parse(params.outputJson);
  } catch {
    params.log.warn("Startup config changes could not be attached to their update run.");
    return;
  }
  if (!isRecord(outputConfig)) {
    params.log.warn("Startup config changes could not be attached to their update run.");
    return;
  }
  const keys = [...new Set([...Object.keys(inputConfig), ...Object.keys(outputConfig)])]
    .filter((key) => !isDeepStrictEqual(inputConfig[key], outputConfig[key]))
    .toSorted();
  const valuePath = params.valuePath
    ? path.relative(path.dirname(params.configPath), path.resolve(params.valuePath))
    : undefined;
  for (const key of keys) {
    const displayKey = valuePath ? valuePath + ":" + key : key;
    const configChange: UpdateDoctorConfigChange = { kind: "key", key: displayKey };
    const row = updateRunStepsFromResultStep({
      name: "gateway startup doctor",
      exitCode: 0,
      configChanges: [configChange],
    }).find((step) => step.configChange?.kind === "key");
    if (!row) {
      continue;
    }
    const step = {
      ...row,
      step: resolveStartupConfigChangeStepName(displayKey),
      status: "skipped" as const,
      endedAtMs: Date.now(),
      configValueHash: resolveStartupConfigValueHash(params.runId, outputConfig[key]),
      ...(valuePath
        ? {
            configValuePath: valuePath,
            configValueKey: key,
          }
        : {}),
    };
    try {
      const recorded = await recordUpdateRunStepAsync(params.runId, step, { env: params.env });
      if (
        !recorded?.steps.some(
          (candidate) =>
            candidate.step === step.step &&
            candidate.status === "skipped" &&
            candidate.configValueHash === step.configValueHash,
        )
      ) {
        params.log.warn("Startup config changes could not be attached to their update run.");
      }
    } catch {
      params.log.warn("Startup config changes could not be attached to their update run.");
    }
  }
}

function pendingStartupConfigChangeIsCommitted(
  step: Pick<
    import("../infra/update-run-record.js").UpdateRunStep,
    "configChange" | "configValueHash" | "configValuePath" | "configValueKey"
  >,
  currentConfig: unknown,
  runId: string,
  configPath: string,
): boolean | undefined {
  if (step.configChange?.kind !== "key" || !step.configValueHash) {
    return undefined;
  }
  let currentValue: unknown;
  if (step.configValuePath && step.configValueKey) {
    try {
      const includePath = path.resolve(path.dirname(configPath), step.configValuePath);
      const parsed = parseJsonWithJson5Fallback(fs.readFileSync(includePath, "utf8"));
      currentValue = isRecord(parsed) ? parsed[step.configValueKey] : undefined;
    } catch {
      return undefined;
    }
  } else {
    if (!isRecord(currentConfig)) {
      return undefined;
    }
    currentValue = currentConfig[step.configChange.key];
  }
  return step.configValueHash === resolveStartupConfigValueHash(runId, currentValue);
}

async function reconcileStartupConfigChangeSteps(params: {
  runId: string;
  env: NodeJS.ProcessEnv;
  configIO: Awaited<ReturnType<typeof createConfigIO>>;
  configPath: string;
  log: { warn: (message: string) => void };
}): Promise<void> {
  let update: Awaited<ReturnType<typeof getUpdateRunAsync>>;
  let currentConfig: unknown;
  try {
    [update, currentConfig] = await Promise.all([
      getUpdateRunAsync(params.runId, { env: params.env }),
      params.configIO.readConfigFileSnapshotForWrite().then(({ snapshot }) => snapshot.parsed),
    ]);
  } catch {
    params.log.warn("Startup config receipts could not be checked against the update run.");
    return;
  }
  for (const step of update?.steps ?? []) {
    if (
      !step.step.startsWith("doctor-config:gateway-startup:") ||
      (step.status !== "pending" && step.status !== "skipped" && step.status !== "in_progress")
    ) {
      continue;
    }
    const committed = pendingStartupConfigChangeIsCommitted(
      step,
      currentConfig,
      params.runId,
      params.configPath,
    );
    if (committed === undefined) {
      params.log.warn(
        "A startup config receipt could not be verified against its committed value.",
      );
      continue;
    }
    const status = committed ? "in_progress" : "skipped";
    if (status === step.status) {
      continue;
    }
    try {
      const recorded = await recordUpdateRunStepAsync(
        params.runId,
        {
          ...step,
          status,
          ...(committed
            ? { startedAtMs: Date.now(), endedAtMs: undefined }
            : { endedAtMs: Date.now() }),
        },
        { env: params.env },
      );
      if (
        !recorded?.steps.some(
          (candidate) => candidate.step === step.step && candidate.status === status,
        )
      ) {
        params.log.warn(
          "A startup config receipt could not be reconciled in its update run.",
        );
      }
    } catch {
      params.log.warn(
        "A startup config receipt could not be reconciled in its update run.",
      );
    }
  }
}

export function measureStateUpgradeStep<T, Args extends unknown[]>(
  name: string,
  run: (...args: Args) => T | Promise<T>,
  ...args: Args
): Promise<T> {
  return measureGatewayBootstrapStep(`cli.bootstrap.state-upgrade.${name}`, () => run(...args));
}

function hasLegacyHeartbeatKeys(raw: unknown): boolean {
  if (!isRecord(raw)) {
    return false;
  }
  if (isRecord(raw.agent) && raw.agent.heartbeat !== undefined) {
    return true;
  }
  if (isRecord(raw.agents)) {
    if (isRecord(raw.agents.defaults) && raw.agents.defaults.heartbeat !== undefined) {
      return true;
    }
    if (isRecord(raw.agents.entries)) {
      for (const entry of Object.values(raw.agents.entries)) {
        if (isRecord(entry) && entry.heartbeat !== undefined) {
          return true;
        }
      }
    }
    if (Array.isArray(raw.agents.list)) {
      for (const entry of raw.agents.list) {
        if (isRecord(entry) && entry.heartbeat !== undefined) {
          return true;
        }
      }
    }
  }
  if (isRecord(raw.channels)) {
    for (const channel of Object.values(raw.channels)) {
      if (!isRecord(channel)) {
        continue;
      }
      if (channel.heartbeat !== undefined || channel.heartbeatVisibility !== undefined) {
        return true;
      }
      if (isRecord(channel.accounts)) {
        for (const account of Object.values(channel.accounts)) {
          if (
            isRecord(account) &&
            (account.heartbeat !== undefined || account.heartbeatVisibility !== undefined)
          ) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

export async function upgradeStateDirectory(params: {
  env: NodeJS.ProcessEnv;
  log: { info: (message: string) => void; warn: (message: string) => void };
  deferRecoveryCleanup?: (cleanup: StateUpgradeRecoveryCleanup) => boolean;
  skipCorruptAgentStores?: boolean;
  retainedRecoveryIntegrityCheck?: "quick";
  updateRunId?: string;
}): Promise<StateUpgradeResult> {
  const { env, log } = params;
  const updateRunId = params.updateRunId;
  const stateDir = path.resolve(resolveStateDir(env));
  if (!fs.existsSync(stateDir)) {
    return { status: "current" };
  }
  const { configIO, snapshot, writeOptions } = await measureStateUpgradeStep(
    "config-read",
    async () => {
      const selectedSnapshot = await readConfigSnapshotBeforeEngineSelection(env);
      const io = createConfigIO({
        env,
        configPath: selectedSnapshot.path,
        observe: false,
        pluginValidation: "core-only",
      });
      return { configIO: io, ...(await io.readConfigFileSnapshotForWrite()) };
    },
  );
  if (updateRunId) {
    setUpdateDoctorConfigWriteIntentHandler((inputConfig, outputJson, valuePath) =>
      persistStartupConfigChangeSteps({
        runId: updateRunId,
        env,
        inputConfig,
        outputJson,
        configPath: snapshot.path,
        valuePath,
        log,
      }),
    );
  }
  const initialSelection = await resolveDatabaseEngineSelection(snapshot.config, env);
  const inventory = await measureStateUpgradeStep("database-inventory", () =>
    withDatabaseEngineSelection(initialSelection, () =>
      discoverDatabases(stateDir, snapshot.config, env, {
        skipCorruptAgentStores: params.skipCorruptAgentStores,
      }),
    ),
  );
  const buildId = resolveRuntimeServiceBuildId() ?? resolveRuntimeServiceCommit();
  let convergenceClean = true;
  const warnMigration = (id: string, error: unknown) => {
    convergenceClean = false;
    log.warn(`${id}: ${formatErrorMessage(error)} Run openclaw doctor --fix. Startup will retry.`);
  };
  let convergedBuild: string | undefined;
  if (snapshot.valid && buildId) {
    try {
      convergedBuild = await measureStateUpgradeStep("receipt-read", () =>
        withDatabaseEngineSelection(initialSelection, () =>
          readConfigMachineState<string>(CONVERGED_BUILD_KEY, { env }),
        ),
      );
    } catch {}
  }
  const convergenceNeeded = !buildId || convergedBuild !== buildId;
  let heartbeatMigration:
    | {
        config: NonNullable<
          ReturnType<
            typeof import("../commands/doctor-heartbeat-legacy.js").tryProjectRetiredHeartbeatConfig
          >
        >;
        changes: string[];
        pendingStateMigration: true;
      }
    | undefined;
  if (
    !snapshot.valid ||
    hasLegacyHeartbeatKeys(snapshot.sourceConfig) ||
    hasLegacyHeartbeatKeys(snapshot.sourceConfigBeforeMigrations) ||
    hasLegacyHeartbeatKeys(snapshot.parsed)
  ) {
    const [{ normalizeHeartbeatRepairSource }, { tryProjectRetiredHeartbeatConfig }] =
      await Promise.all([
        import("../commands/doctor-automatic-heartbeat-repair.js"),
        import("../commands/doctor-heartbeat-legacy.js"),
      ]);
    const heartbeatSource = normalizeHeartbeatRepairSource(snapshot);
    const projectedHeartbeat = tryProjectRetiredHeartbeatConfig(heartbeatSource.sourceConfig);
    heartbeatMigration =
      projectedHeartbeat && !isDeepStrictEqual(projectedHeartbeat, heartbeatSource.sourceConfig)
        ? {
            config: projectedHeartbeat,
            changes: [...heartbeatSource.changes, ...heartbeatSource.warnings],
            pendingStateMigration: true as const,
          }
        : undefined;
  }
  let configRepair: AutomaticConfigRepairPlan | null = null;
  if (convergenceNeeded || !snapshot.valid || heartbeatMigration) {
    try {
      configRepair = await measureStateUpgradeStep("config-plan", async () => {
        const { planAutomaticConfigRepair } =
          await import("../commands/doctor/shared/automatic-config-repair.js");
        return planAutomaticConfigRepair(snapshot, heartbeatMigration, env, inventory);
      });
    } catch (error) {
      if (!snapshot.valid) {
        throw error;
      }
      warnMigration("config migration", error);
    }
  }
  let includeRepair: LegacyConfigUpdatePlan | undefined;
  if (
    (convergenceNeeded || !snapshot.valid) &&
    !configRepair &&
    !heartbeatMigration &&
    snapshot.includedPaths?.length
  ) {
    try {
      const plan = await measureStateUpgradeStep("included-config-plan", async () => {
        const [
          { withArtifactPreservingStateReads },
          { planLegacyConfigWithPluginContracts },
          { readPluginDoctorContracts },
        ] = await Promise.all([
          import("./artifact-preserving-state-reads.js"),
          import("../commands/doctor/legacy-config-repair.js"),
          import("../plugins/doctor-contract-registry.js"),
        ]);
        return withArtifactPreservingStateReads(async () =>
          planLegacyConfigWithPluginContracts(
            await readPluginDoctorContracts({
              config: snapshot.sourceConfig,
              env,
              surface: "configRepair",
            }),
            snapshot,
            writeOptions,
          ),
        );
      });
      includeRepair = plan?.changes.length ? plan : undefined;
    } catch (error) {
      if (!snapshot.valid) {
        throw error;
      }
      warnMigration("included config migration", error);
    }
  }
  if (configRepair) {
    const warnings = configRepair.snapshot.warnings.filter(
      (warning) =>
        !snapshot.warnings.some(
          (existing) => existing.path === warning.path && existing.message === warning.message,
        ),
    );
    if (warnings.length > 0) {
      for (const warning of warnings) {
        log.warn(`config migration: ${warning.message} Run openclaw doctor --fix.`);
      }
    }
  }
  const includeBoundary = includeRepair
    ? (await import("../config/mutate.js")).resolveConfigIncludeWriteBoundary({
        snapshot,
        nextConfig: includeRepair.nextConfig,
      })
    : null;
  const includeTarget = includeBoundary
    ? writeOptions.includeFileTargetsForWrite?.[includeBoundary.includePath]
    : undefined;
  let configWritePending =
    configRepair !== null && !isDeepStrictEqual(configRepair.config, snapshot.sourceConfig);
  let workDeferred = false;
  if (snapshot.valid && (configWritePending || includeRepair)) {
    try {
      const readOnly = resolveIsConfigReadOnly(env);
      const mountRefusal = readOnly
        ? null
        : (await import("../config/mutate.js")).configRepairMountRefusal(
            snapshot.path,
            includeTarget,
          );
      if (readOnly || mountRefusal) {
        log.warn(
          `config migration: The valid config is ${readOnly ? "read-only" : "a single-file mount"}; its write was skipped. Pending changes: ${(configRepair?.changes ?? includeRepair?.changes ?? []).join("; ")} Run openclaw doctor --fix after making it writable.`,
        );
        configRepair = null;
        includeRepair = undefined;
        configWritePending = false;
        workDeferred = true;
      } else if (snapshot.exists) {
        if (configWritePending) {
          const { captureConfigRootWriteTarget } = await import("../config/io.write-safety.js");
          captureConfigRootWriteTarget(snapshot.path, fs);
        }
        await fs.promises.access(path.dirname(snapshot.path), fs.constants.W_OK);
        if (includeTarget) {
          await fs.promises.access(path.dirname(includeTarget), fs.constants.W_OK);
        }
      }
    } catch (error) {
      warnMigration("config migration", error);
      configRepair = null;
      includeRepair = undefined;
      configWritePending = false;
    }
  }
  if (snapshot.exists && !snapshot.valid && !configRepair && !includeRepair) {
    return {
      status: "refused",
      reason: `The config is invalid (${snapshot.issues
        .slice(0, 3)
        .map((issue) => `${issue.path}: ${issue.message}`)
        .join("; ")}). Run openclaw config validate before retrying the update.`,
    };
  }
  const config = configRepair?.config ?? includeRepair?.config ?? snapshot.config;
  const mandatoryConfig = snapshot.valid ? snapshot.config : config;
  const selection = await resolveDatabaseEngineSelection(config, env);
  const result = await withDatabaseEngineSelection(
    selection,
    async (): Promise<StateUpgradeResult> => {
      const outdated = outdatedDatabases(inventory.targets);
      const protectedTargets = floorRaisingDatabases(inventory.targets);
      let dataMigrations: readonly DoctorStartupMigration[] = [];
      let dataPlanningFailed = false;
      if (convergenceNeeded || heartbeatMigration) {
        try {
          dataMigrations = await measureStateUpgradeStep("automation-plan", async () => {
            const [{ withArtifactPreservingStateReads }, { planDoctorStartupMigrations }] =
              await Promise.all([
                import("./artifact-preserving-state-reads.js"),
                import("../commands/doctor-startup-migrations.js"),
              ]);
            return withArtifactPreservingStateReads(() =>
              planDoctorStartupMigrations({ cfg: config, env }),
            );
          });
        } catch (error) {
          dataPlanningFailed = true;
          if (outdated.length === 0) {
            warnMigration("automation migration planning", error);
          }
        }
      }
      const hasDataWork = dataMigrations.some((owner) => owner.pending !== "none");
      let upgraded = outdated.length > 0;
      let legacySources = false;
      let bestEffortOnly = false;
      let restore: StateUpgradeRestore | undefined;
      try {
        restore = await measureStateUpgradeStep("recovery-read", beginStateUpgradeRestore, env);
        const futureConfig = Boolean(
          restore &&
          snapshot.valid &&
          shouldWarnOnTouchedVersion(VERSION, snapshot.sourceConfig.meta?.lastTouchedVersion),
        );
        const restampConfig =
          futureConfig && !configWritePending && !includeRepair && !heartbeatMigration;
        legacySources =
          mandatoryConfig === snapshot.config && inventory.legacySources === true
            ? true
            : await measureStateUpgradeStep("legacy-sources", () =>
                hasStartupLegacyStateSources(stateDir, mandatoryConfig, env, inventory),
              );
        bestEffortOnly = outdated.length === 0 && snapshot.valid && !legacySources && !futureConfig;
        const skipMigration =
          outdated.length === 0 &&
          !configRepair &&
          !includeRepair &&
          !restampConfig &&
          !legacySources &&
          !hasDataWork &&
          (!convergenceNeeded ||
            !inventory.targets.some((target) => target.kind === "state" && target.version > 0));
        if (((configRepair || includeRepair) && !snapshot.valid) || restampConfig) {
          const { configRepairMountRefusal } = await import("../config/mutate.js");
          const reason = configRepairMountRefusal(snapshot.path, includeTarget);
          if (reason) {
            return { status: "refused", reason };
          }
        }
        if (restore && !skipMigration) {
          if (includeRepair && includeTarget && !isUpgradeRestorePath(stateDir, includeTarget)) {
            const reason = `The release trial cannot restore changed included config ${includeTarget}. Run openclaw doctor --fix before retrying the update. Nothing live was changed.`;
            if (bestEffortOnly) {
              warnMigration("included config migration", reason);
              return { status: "current" };
            }
            return { status: "refused", reason };
          }
          const refusal = stateUpgradeRefusal(inventory, stateDir);
          if (refusal) {
            if (bestEffortOnly) {
              warnMigration("startup migration", refusal);
              return { status: "current" };
            }
            return { status: "refused", reason: refusal };
          }
        }
        if (!skipMigration) {
          const { closeOpenClawStateDatabaseAsync } = await import("./openclaw-state-db-cache.js");
          await closeOpenClawStateDatabaseAsync();
        }
        const migrationPaths = new Set(
          dataMigrations.flatMap((owner) => (owner.prepareBackup ? owner.databasePaths : [])),
        );
        const restoreTargets = skipMigration
          ? []
          : [
              ...inventory.targets.filter(
                (target) => protectedTargets.includes(target) || migrationPaths.has(target.path),
              ),
              ...dataMigrations.flatMap((owner) => owner.fileTargets ?? []),
              ...(configWritePending || includeRepair || restampConfig
                ? [{ path: snapshot.path, engine: "file" as const }]
                : []),
              ...(includeRepair && includeTarget
                ? [{ path: includeTarget, engine: "file" as const }]
                : []),
            ];
        const defer =
          outdated.length === 0 && (!restore || restoreTargets.length === 0)
            ? params.deferRecoveryCleanup
            : undefined;
        if (!skipMigration || defer) {
          await measureStateUpgradeStep(
            "recovery-prune",
            pruneGenerations,
            stateDir,
            restore?.generation ?? buildId ?? VERSION,
            () => [
              ...readPinnedVersions(path.join(stateDir, "state", "openclaw.sqlite")),
              ...(restore?.existing?.files.flatMap(({ preimage }) =>
                preimage ? [preimage] : [],
              ) ?? []),
            ],
            new Set([
              ...inventory.targets.map((target) => target.path),
              snapshot.path,
              ...(restore?.existing?.files.map((file) => file.live) ?? []),
            ]),
            {
              config,
              activeAnchors: inventory.targets
                .filter((target) => target.engine === "postgres")
                .map((target) => target.path),
              warn: log.warn,
              defer,
              deferOnly: skipMigration,
            },
          );
        }
        if (restore && !skipMigration) {
          const postgres = protectedTargets.filter((target) => target.engine === "postgres");
          if (postgres.length > 0) {
            const { preflightPostgresUpgrade } = await import("../snapshot/database-backup.js");
            await preflightPostgresUpgrade(
              postgres.map((target) => target.path),
              config,
            );
          }
        }
        const completeRestore = await measureStateUpgradeStep(
          "recovery-publish",
          publishStateUpgradeRestore,
          restore,
          { targets: restoreTargets, config },
        );
        if (skipMigration) {
          completeRestore?.();
          return { status: "current" };
        }
        const [
          { backupDoctorMigrationDatabases, captureFreshDoctorMigrationTables },
          { recordDoctorMigrationFullBackup, runWithDoctorMigrationBackup },
          {
            formatStartupMigrationFailure,
            logStateMigrationResult,
            throwIfDoctorStateMigrationRefused,
          },
          { closeOpenClawStateDatabaseAsync },
          { CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION },
          { openOpenClawStateDatabaseForDoctor, prepareOpenClawStateDatabaseSchema },
          { admitOpenClawMaintenanceLiveAuthorityReads },
          { writeConfigMachineStateAsync },
        ] = await Promise.all([
          import("../commands/doctor-migration-backup.js"),
          import("../infra/update-doctor-migration-attribution.js"),
          import("../infra/state-migrations.messages.js"),
          import("./openclaw-state-db-cache.js"),
          import("./openclaw-state-db-contract.js"),
          import("./openclaw-state-db.js"),
          import("./openclaw-state-maintenance-context.js"),
          import("./config-machine-state-async.js"),
        ]);
        const migrationResult = await runWithDoctorMigrationBackup(
          captureFreshDoctorMigrationTables,
          async (): Promise<StateUpgradeResult> => {
            for (const file of restore?.existing?.files ?? []) {
              if (file.preimage !== null) {
                recordDoctorMigrationFullBackup(file.live, { path: file.preimage });
              }
            }
            const credentialMigrations = outdated.filter(
              (target) =>
                target.kind === "state" &&
                target.engine === "sqlite" &&
                target.version < CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION,
            );
            if (!restore && credentialMigrations.length > 0) {
              const paths = credentialMigrations.map((target) => target.path);
              const backup = await backupDoctorMigrationDatabases({
                env,
                databasePaths: paths,
                pendingDatabasePaths: paths,
                pendingMigrations: credentialMigrations.map((target) => ({
                  kind: target.kind,
                  path: target.path,
                  foundVersion: target.version,
                  supportedVersion: expectedVersion(target),
                })),
              });
              logStateMigrationResult(backup, log);
              if (backup.warnings.length > 0) {
                throw new Error(backup.warnings.join("\n"));
              }
            }
            try {
              for (const target of outdated.filter((entry) => entry.kind === "state")) {
                if (target.engine === "sqlite") {
                  const prepared = await prepareOpenClawStateDatabaseSchema(
                    { path: target.path, env },
                    "doctor-preparation",
                  );
                  logStateMigrationResult(prepared, log);
                  if (prepared.warnings.length > 0) {
                    throw new Error(prepared.warnings.join("\n"));
                  }
                }
                await openOpenClawStateDatabaseForDoctor({
                  path: target.path,
                  env,
                  ...(target.version < CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION
                    ? { clientCredentialMigrationFromVersion: target.version }
                    : {}),
                });
                log.info(`Migrated ${target.path} in place from schema ${target.version}.`);
              }
              const agents = outdated.filter((target) => target.kind === "agent");
              if (agents.length > 0) {
                const [
                  { openAgentEngineStore },
                  { withAgentDatabaseMaintenanceLease },
                  { ensureOpenClawAgentDatabaseSchema },
                ] = await Promise.all([
                  import("./openclaw-agent-db-engine.js"),
                  import("./openclaw-agent-db-maintenance-lease.js"),
                  import("./openclaw-agent-db-schema.js"),
                ]);
                await withAgentDatabaseMaintenanceLease(
                  { env, processBound: true, schemaPolicy: "existing" },
                  async (lease) => {
                    for (const target of agents) {
                      lease.assertOwned();
                      try {
                        using database = openNodeSqliteDatabase(target.path);
                        if (target.engine === "postgres") {
                          const engine = openAgentEngineStore(
                            database,
                            target.agentId!,
                            target.path,
                            true,
                          );
                          if (engine !== database) {
                            engine.close();
                          }
                        } else {
                          ensureOpenClawAgentDatabaseSchema(database, {
                            agentId: target.agentId!,
                            path: target.path,
                            env,
                            register: true,
                            versionMigrationOnly: true,
                            onMigrationWarning: (warning) => log.warn(warning),
                          });
                        }
                      } catch (error) {
                        if (sqliteErrorCode(error) === undefined) {
                          throw error;
                        }
                        throw new Error(
                          `${formatSchemaMigrationFailure("Failed migrating agent database schema", target.path, error)} ${SCHEMA_RECOVERY}`,
                          { cause: error },
                        );
                      }
                      log.info(`Migrated ${target.path} in place from schema ${target.version}.`);
                    }
                  },
                );
              }
              admitOpenClawMaintenanceLiveAuthorityReads(resolveOpenClawStateSqlitePath(env));
              if (
                protectedTargets.length > 0 ||
                (!snapshot.valid && (configRepair || includeRepair)) ||
                heartbeatMigration ||
                legacySources
              ) {
                const [
                  { prepareLegacySessionSurfaces },
                  { autoMigrateLegacyState, detectLegacyStateMigrations },
                  { hasPendingSharedAuthCleanup, inspectSharedAuthLegacySourceFile },
                ] = await Promise.all([
                  import("../plugins/legacy-session-surfaces.js"),
                  import("../infra/state-migrations.doctor.js"),
                  import("../agents/auth-profiles/shared-store-bootstrap.js"),
                ]);
                const legacySessionSurfaces = await measureStateUpgradeStep(
                  "legacy-session-surfaces",
                  prepareLegacySessionSurfaces,
                  {
                    config: mandatoryConfig,
                    env,
                  },
                );
                const legacyState = await measureStateUpgradeStep(
                  "legacy-plan",
                  detectLegacyStateMigrations,
                  {
                    cfg: mandatoryConfig,
                    env,
                    doctorOnlyStateMigrations: true,
                    invocationPurpose: "startup",
                    skipCorruptAgentStores: params.skipCorruptAgentStores,
                    legacySessionSurfaces,
                  },
                );
                const legacyWork = hasRealLegacyWork(
                  legacyState,
                  env,
                  inventory.targets,
                  inspectSharedAuthLegacySourceFile,
                  hasPendingSharedAuthCleanup,
                );
                const legacy = legacyWork
                  ? await measureStateUpgradeStep("legacy-apply", autoMigrateLegacyState, {
                      invocationPurpose: "startup",
                      cfg: mandatoryConfig,
                      env,
                      doctorOnlyStateMigrations: true,
                      skipCorruptAgentStores: params.skipCorruptAgentStores,
                      configIncludedPaths: snapshot.includedPaths,
                      legacySessionSurfaces,
                    })
                  : undefined;
                upgraded ||= legacyWork;
                if (legacy) {
                  logStateMigrationResult(legacy, log);
                  throwIfDoctorStateMigrationRefused(legacy.stepReceipts);
                } else if (legacyState.agentDir.hasInspectionFailures) {
                  logStateMigrationResult({ ...legacyState, changes: [] }, log);
                  if (legacyState.warningDisposition !== "recoverable") {
                    return {
                      status: "refused",
                      reason: formatStartupMigrationFailure(legacyState.warnings),
                    };
                  }
                }
                const postSessionPluginMigration = legacy?.postSessionPluginMigration;
                const sessionRepairNeeded =
                  (postSessionPluginMigration &&
                    postSessionPluginMigration.step.requiredness !== "not-required") ||
                  (await hasStartupSessionImportSources(stateDir, mandatoryConfig, env));
                const startup = sessionRepairNeeded
                  ? (await import("./agent-database-startup.js")).getAgentDatabaseStartupAdmission()
                  : undefined;
                if (sessionRepairNeeded && (legacyWork || startup)) {
                  upgraded = true;
                  const { noteSessionTranscriptHealth } =
                    await import("../commands/doctor-session-transcripts.js");
                  await measureStateUpgradeStep("transcripts-apply", noteSessionTranscriptHealth, {
                    cfg: mandatoryConfig,
                    env,
                    shouldRepair: true,
                    invocationPurpose: "startup",
                    retainedRecoveryIntegrityCheck: params.retainedRecoveryIntegrityCheck,
                    postSessionPluginMigration,
                    postSessionPluginMigrationPlanBound: true,
                    onStepReceipt: (receipt) => throwIfDoctorStateMigrationRefused([receipt]),
                    onWarnings: (warnings) => {
                      for (const warning of warnings) {
                        log.warn(warning);
                      }
                    },
                  });
                }
              }
            } finally {
              await closeOpenClawStateDatabaseAsync();
            }
            if (restampConfig) {
              const { replaceConfigFile } = await import("../config/mutate.js");
              await replaceConfigFile({
                sourceConfig: snapshot.sourceConfig,
                snapshot,
                io: configIO,
                afterWrite: { mode: "none", reason: "automatic migration" },
                writeOptions: {
                  ...writeOptions,
                  lastTouchedVersionOverride: VERSION,
                  skipOutputLogs: true,
                  skipRuntimeSnapshotRefresh: true,
                },
              });
              upgraded = true;
            }
            let migrationName = "config migration";
            const applyConfigRepairs = async () => {
              migrationName = "config migration";
              if (configRepair && (configWritePending || heartbeatMigration)) {
                const { commitAutomaticConfigRepair } =
                  await import("../commands/doctor/shared/automatic-config-repair.js");
                await commitAutomaticConfigRepair(
                  configRepair,
                  snapshot,
                  heartbeatMigration
                    ? async (current) => {
                        const [{ normalizeHeartbeatRepairSource }, { retireHeartbeatWithDoctor }] =
                          await Promise.all([
                            import("../commands/doctor-automatic-heartbeat-repair.js"),
                            import("../commands/doctor-heartbeat-retirement.js"),
                          ]);
                        const source = normalizeHeartbeatRepairSource(current);
                        const retired = await retireHeartbeatWithDoctor(
                          source.sourceConfig,
                          env,
                          (warnings) => log.warn(warnings.join("\n")),
                        );
                        if (!isDeepStrictEqual(retired, heartbeatMigration.config)) {
                          throw new Error(
                            "Heartbeat migration changed after validation; config was retained.",
                          );
                        }
                      }
                    : undefined,
                );
                log.info(`Migrated config: ${configRepair.changes.join("; ")}`);
                upgraded ||= configWritePending;
              }
              if (includeRepair) {
                migrationName = "included config migration";
                const { repairLegacyConfigForUpdateChannel } =
                  await import("../commands/doctor/legacy-config-repair.js");
                const repaired = await repairLegacyConfigForUpdateChannel({
                  configSnapshot: snapshot,
                  plan: includeRepair,
                  jsonMode: true,
                });
                upgraded ||= repaired.repaired;
                if (repaired.repaired) {
                  upgraded = true;
                }
                for (const warning of repaired.warnings ?? []) {
                  log.warn(warning);
                }
              }
            };
            if (!snapshot.valid || futureConfig) {
              await measureStateUpgradeStep("config-apply", applyConfigRepairs);
            }
            if (upgraded || heartbeatMigration || dataPlanningFailed) {
              try {
                dataMigrations = await measureStateUpgradeStep("automation-plan", async () => {
                  const { planDoctorStartupMigrations } =
                    await import("../commands/doctor-startup-migrations.js");
                  return planDoctorStartupMigrations({ cfg: config, env });
                });
              } catch (error) {
                warnMigration("automation migration planning", error);
              }
            }
            try {
              if (snapshot.valid && !futureConfig) {
                await measureStateUpgradeStep("config-apply", applyConfigRepairs);
              }
              for (const owner of dataMigrations) {
                if (owner.pending === "none") {
                  continue;
                }
                migrationName = owner.id;
                if (owner.pending === "undecidable") {
                  workDeferred = true;
                  log.warn(`${owner.id}: migration needs your choice. Run openclaw doctor.`);
                  continue;
                }
                const migrated = await measureStateUpgradeStep("automation-apply", owner.apply);
                logStateMigrationResult(migrated, log);
                upgraded ||= migrated.changes.length > 0;
              }
            } catch (error) {
              warnMigration(migrationName, error);
              log.warn(
                "Startup convergence stopped; earlier migration changes remain committed. The next start will retry.",
              );
            } finally {
              await closeOpenClawStateDatabaseAsync();
            }
            completeRestore?.();
            if (
              convergenceNeeded &&
              convergenceClean &&
              buildId &&
              inventory.targets.some((target) => target.kind === "state" && target.version > 0)
            ) {
              if (restore) {
                trialConvergence = workDeferred ? undefined : { buildId, env };
                return { status: upgraded ? "upgraded" : "current" };
              }
              try {
                await measureStateUpgradeStep("receipt-write", () =>
                  writeConfigMachineStateAsync(CONVERGED_BUILD_KEY, buildId, { env }),
                );
              } catch (error) {
                warnMigration("converged build record", error);
              } finally {
                await closeOpenClawStateDatabaseAsync();
              }
            }
            return { status: upgraded ? "upgraded" : "current" };
          },
        );
        return migrationResult;
      } catch (error) {
        if (bestEffortOnly) {
          warnMigration("startup migration", error);
          return { status: upgraded ? "upgraded" : "current" };
        }
        return { status: "refused", reason: formatErrorMessage(error) };
      }
    },
  );
  if (updateRunId) {
    await reconcileStartupConfigChangeSteps({
      runId: updateRunId,
      env,
      configIO,
      configPath: snapshot.path,
      log,
    });
  }
  return result;
}

function readPinnedVersions(statePath: string): Set<string> {
  try {
    using db = openNodeSqliteDatabase(statePath, { readOnly: true });
    return new Set(
      (
        db
          .prepare("SELECT event_key FROM diagnostic_events WHERE scope = ?")
          // SAFETY: the statement fixes the column names and types of each row.
          .all("upgrade.pin") as Array<{ event_key: string }>
      ).map((row) => row.event_key),
    );
  } catch {
    return new Set();
  }
}

export function explainMachineFailure(error: unknown, stateDir: string): unknown {
  // SAFETY: node:fs and node:sqlite report optional code/message fields on errors.
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  // SAFETY: only the optional Error message is read.
  const message = (error as Error | undefined)?.message ?? "";
  return code === "ENOSPC" ||
    code === "EIO" ||
    code === "EDQUOT" ||
    code === "EROFS" ||
    /SQLITE_FULL|database or disk is full|disk I\/O error/iu.test(message)
    ? new Error(
        `State migration to ${resolveRuntimeServiceBuildId() ?? VERSION} stopped: ${message}. Free disk space, keep the recovery files in ${stateDir}, and start the Gateway again.`,
        { cause: error },
      )
    : error;
}

function hasRealLegacyWork(
  detected: LegacyStateDetection,
  env: NodeJS.ProcessEnv,
  targets: readonly DatabaseTarget[],
  inspectSharedAuthLegacySourceFile: typeof import("../agents/auth-profiles/shared-store-bootstrap.js").inspectSharedAuthLegacySourceFile,
  hasPendingSharedAuthCleanup: typeof import("../agents/auth-profiles/shared-store-bootstrap.js").hasPendingSharedAuthCleanup,
): boolean {
  for (const [kind, source] of Object.entries(detected)) {
    if (
      kind !== "sharedAuthStore" &&
      (kind !== "stateSchema" ||
        targets.some((target) => target.kind === "state" && target.version > 0)) &&
      source !== null &&
      typeof source === "object" &&
      "hasLegacy" in source &&
      source.hasLegacy
    ) {
      return true;
    }
  }
  if (detected.worktrees.pathRewrites.length > 0 || detected.deviceIdentity.hasInvalidCanonical) {
    return true;
  }
  const auth = detected.sharedAuthStore;
  if (!auth.hasLegacy) {
    return false;
  }
  if (auth.held || auth.conflictingSourcePath) {
    return true;
  }
  const file = inspectSharedAuthLegacySourceFile(auth.sourcePath);
  return (
    (file.status === "present" && file.size > 0) ||
    hasPendingSharedAuthCleanup(env, auth.sourcePath, { artifactPreservingReadOnly: true })
  );
}
