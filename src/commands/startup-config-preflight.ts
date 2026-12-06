import { cloneEnvWithPlatformSemantics } from "../config/config-env-vars.js";
import type { ConfigSnapshotReadMeasure, ConfigSnapshotReadOptions } from "../config/io.js";
import { resolveStateDir } from "../config/paths.js";
import type { ConfigFileSnapshot } from "../config/types.js";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import { getDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { assertDatabasePortStartupAllowed } from "../infra/database-port-recovery.js";
import type { StartupMigrationLease } from "../infra/startup-migration-checkpoint.js";
import { recordStartupMigrationWarnings } from "../infra/state-migrations.messages.js";
import { RetiredStateFormatError } from "../infra/state-migrations.retired-files.js";
import { assertNoRetiredRuntimeStateFiles } from "../infra/state-migrations.retired-runtime-files.js";
import { readPluginDoctorContracts } from "../plugins/doctor-contract-registry.js";
import {
  getPluginCache,
  getPluginMetadataSnapshotCache,
  withPluginCache,
  type PluginCache,
} from "../plugins/plugin-cache.js";
import { setActiveDegradedPlugins } from "../plugins/runtime-degraded-state.js";
import { withLiveStateReads } from "../state/artifact-preserving-state-reads.js";
import { restorePrivateStateStoreModes } from "../state/openclaw-state-db-permissions.js";
import {
  readAdmittedConfigSnapshot,
  createConfigPreflightSnapshotReader,
  type ConfigPreflightSnapshotRead,
} from "./config-preflight-snapshot.js";
import { measureDoctorConfigPreflightStep } from "./doctor-config-preflight-measure.js";
import {
  rethrowStartupConfigFailure,
  throwStartupMigrationGuardRejected,
} from "./doctor-startup-migration-refusal.js";
import { cleanupStartupPluginSourceCaptures } from "./startup-plugin-source-captures.js";

// Persistent lease loss must reach the operator instead of retrying startup forever.
const STARTUP_LEASE_ATTEMPTS = 3;
export type StartupConfigPreflightOptions = {
  gateway: boolean;
  observe?: boolean;
  measure?: ConfigSnapshotReadMeasure;
  validateStartupConfig?: (snapshot: ConfigFileSnapshot) => void | Promise<void>;
  beforeStatePreparation?: (snapshot?: ConfigFileSnapshot) => Promise<boolean>;
};

export type StartupConfigPreflightResult = ReturnType<typeof result> & {
  pluginCache?: PluginCache;
};

/** Prepare runtime state, including backed-up client credential migration through Doctor custody. */
export async function runStartupConfigPreflight(
  options: StartupConfigPreflightOptions,
): Promise<StartupConfigPreflightResult> {
  assertDatabasePortStartupAllowed(resolveStateDir(process.env));
  for (let attempt = 1; ; attempt++) {
    await using snapshots = createConfigPreflightSnapshotReader();
    const { withSqliteReadOnlyWorkerScope } = await import("../infra/sqlite-readonly-worker.js");
    try {
      const prepared = await withSqliteReadOnlyWorkerScope(() =>
        prepareStartupConfig(options, snapshots),
      );
      return {
        ...prepared,
        pluginCache: await snapshots.takePluginCache(prepared.pluginMetadataSnapshot),
      };
    } catch (error) {
      const { StartupMigrationLeaseLostError } =
        await import("../infra/startup-migration-checkpoint.js");
      if (error instanceof StartupMigrationLeaseLostError && attempt < STARTUP_LEASE_ATTEMPTS) {
        recordStartupMigrationWarnings(["Startup migration lease lost; reacquiring and retrying."]);
        continue;
      }
      if (options.gateway) {
        rethrowStartupConfigFailure(error);
      }
      throw error;
    }
  }
}

function readStartupStateWarnings(env: NodeJS.ProcessEnv): string[] {
  try {
    assertNoRetiredRuntimeStateFiles(resolveStateDir(env), env);
    return [];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return [
      error instanceof RetiredStateFormatError && error.cause === undefined
        ? `Retired runtime state was left unchanged for Doctor; no import was attempted. ${message}`
        : `Could not inspect retired runtime state: ${message}; run openclaw doctor`,
    ];
  }
}

async function prepareStartupConfig(
  options: StartupConfigPreflightOptions,
  snapshots: ReturnType<typeof createConfigPreflightSnapshotReader>,
): Promise<StartupConfigPreflightResult> {
  let env = process.env;
  const measure: ConfigSnapshotReadMeasure = options.measure ?? (async (_name, run) => await run());
  // Gateway startup reads under its migration lease and adopts the verified cache itself.
  // Other commands read once before their action, so the invocation's cache keeps the
  // plugin metadata for the plugin registry and the run instead of scanning it again.
  const readSnapshot = (readOptions?: Pick<ConfigSnapshotReadOptions, "isolateEnv">) =>
    snapshots.read({
      purpose: "startup",
      allowCurrentPluginMetadata: !options.gateway,
      includePluginMetadata: true,
      isolateEnv: readOptions?.isolateEnv,
      skipPluginValidation: false,
      observe: options.gateway ? false : options.observe,
      measure,
    });
  const beforeStatePreparation = async (snapshot?: ConfigFileSnapshot) => {
    if (options.beforeStatePreparation && !(await options.beforeStatePreparation(snapshot))) {
      throwStartupMigrationGuardRejected();
    }
    return true;
  };
  if (!options.gateway) {
    const read = await readSnapshot();
    await beforeStatePreparation(read.snapshot);
    if (read.snapshot.valid && options.observe !== false) {
      await cleanupStartupPluginSourceCaptures(env);
    }
    recordStartupMigrationWarnings(readStartupStateWarnings(env));
    return result(read);
  }

  const { refreshStartupPluginQuarantine } =
    await import("./doctor-config-preflight-plugin-verification.js");
  const readAdmitted = () =>
    readAdmittedConfigSnapshot({
      env,
      readSnapshot,
      validateConfig: options.validateStartupConfig,
      beforeStatePreparation,
      prepareClientCredentials: async (snapshot) => {
        const { prepareStartupClientCredentials } = await import("./startup-client-credentials.js");
        // Repair modes broadened by remount before strict startup credential reads.
        restorePrivateStateStoreModes(env);
        await prepareStartupClientCredentials({ env, config: snapshot.config });
      },
    });
  let read = await readAdmitted();
  env = cloneEnvWithPlatformSemantics(process.env);
  if (!read.snapshot.valid) {
    return result(read);
  }
  let lease: StartupMigrationLease | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let heartbeatError: Error | undefined;
  const assertHeartbeatCurrent = () => {
    if (heartbeatError) {
      throw heartbeatError;
    }
  };
  const assertLeaseCurrent = () => {
    assertHeartbeatCurrent();
    lease?.assertOwned();
  };
  try {
    if (read.recovery) {
      const { acquireStartupMigrationLeaseWithWait } =
        await import("../infra/startup-migration-checkpoint.js");
      lease = await measureDoctorConfigPreflightStep("migration-lease", () =>
        acquireStartupMigrationLeaseWithWait({ env }),
      );
      heartbeat = setInterval(() => {
        try {
          lease?.heartbeat();
        } catch (error) {
          heartbeatError =
            error instanceof Error
              ? error
              : new Error("OpenClaw startup lease heartbeat failed.", { cause: error });
        }
      }, 60_000);
      heartbeat.unref();
      const { withPluginLifecycleLease } = await import("../plugins/plugin-lifecycle-lease.js");
      let recoveredConfig = false;
      await withPluginLifecycleLease(
        { env, assertCurrent: assertLeaseCurrent, processBound: true },
        async (pluginLease) => {
          // Refuse backup drift before a fresh plan can skip the changed candidate.
          read.recovery?.assertBackupUnchanged();
          read = await readAdmitted();
          if (!read.snapshot.valid) {
            return;
          }
          assertLeaseCurrent();
          if (read.recovery) {
            await read.recovery.apply(() => pluginLease.assertOwned());
            recoveredConfig = true;
          }
        },
      );
      if (recoveredConfig) {
        const { planRequiredDreamingStartupMigration } =
          await import("./doctor-startup-migrations.js");
        const dreaming = await withLiveStateReads(() => planRequiredDreamingStartupMigration(env));
        // Only pending retirement needs the offline cutover after recovery.
        // Ordinary config recovery leaves deferred session sources to Doctor.
        read = dreaming ? await readAdmitted() : await readSnapshot();
      }
      if (!read.snapshot.valid) {
        return result(read);
      }
    }
    const [{ initializeNativeOpenClawStateDatabase }, { isStatePostgres }] = await Promise.all([
      import("../state/openclaw-state-db.js"),
      import("../state/openclaw-state-db-engine.js"),
    ]);
    await beforeStatePreparation(read.snapshot);
    assertLeaseCurrent();
    // Native clients can create a version-zero catalog before the first Gateway.
    // Finish that producer's bootstrap after read admission releases its snapshot,
    // before webhook history or other runtime tables are consumed.
    if (!isStatePostgres()) {
      const [
        { initializeFreshDaemonRuntimePinMigration },
        { withStateDatabaseColdAdmission },
        { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS },
        { resolveOpenClawStateSqlitePath },
      ] = await Promise.all([
        import("../infra/state-migrations.daemon-runtime-pins.js"),
        import("../infra/gateway-state-owner.js"),
        import("../state/openclaw-state-db-contract.js"),
        import("../state/openclaw-state-db.paths.js"),
      ]);
      // A concurrent CLI (e.g. `gateway status` loading the device identity) can hold a
      // transient schema lease here. Both steps are idempotent, so wait for it within the
      // busy timeout; offline maintenance (Doctor, migrations) still refuses immediately.
      withStateDatabaseColdAdmission(
        {
          databasePath: resolveOpenClawStateSqlitePath(env),
          busyTimeoutMs: OPENCLAW_SQLITE_BUSY_TIMEOUT_MS,
        },
        () => {
          initializeNativeOpenClawStateDatabase({ env });
          initializeFreshDaemonRuntimePinMigration(env);
        },
      );
    }
    const {
      HISTORICAL_WEBHOOK_CHANNELS,
      prepareUnwrittenWebhookCompletion,
      readWebhookCompletion,
    } = await import("./doctor/shared/legacy-webhook-pins.js");
    const webhookCompletion = await withLiveStateReads(
      () => readWebhookCompletion(read.snapshot.sourceConfig, env),
      { startupConfig: true },
    );
    const pendingWebhookChannels =
      webhookCompletion === true
        ? []
        : HISTORICAL_WEBHOOK_CHANNELS.filter((id) => !Object.hasOwn(webhookCompletion ?? {}, id));
    if (pendingWebhookChannels.length) {
      const migration = await measureDoctorConfigPreflightStep("webhook-readiness", async () => {
        const contracts = await readPluginDoctorContracts({
          config: read.snapshot.sourceConfig,
          env,
          manifestRegistry: read.pluginMetadataSnapshot?.manifestRegistry,
          pluginIds: pendingWebhookChannels,
          historicalWebhookListeners: true,
          surface: "configRepair",
          assertCurrent: assertLeaseCurrent,
        });
        assertLeaseCurrent();
        return withEngineStoreAdmission(() =>
          contracts.applyCompatibilityMigrations(read.snapshot.sourceConfig, {
            historicalWebhookCompletion: { marker: webhookCompletion },
            startup: true,
          }),
        );
      });
      if (migration.warnings?.length) {
        throw new Error(migration.warnings.join("\n"));
      }
      const completion = prepareUnwrittenWebhookCompletion(read.snapshot, migration, env);
      if (!completion && migration.changes.length) {
        const { StartupMaintenanceRequiredError } =
          await import("../infra/startup-maintenance-required.js");
        throw new StartupMaintenanceRequiredError(
          "state-migrations",
          `Webhook listeners require config migration. Run \`openclaw doctor --fix\`, then restart. Startup left the config unchanged.\n${migration.changes.join("\n")}`,
        );
      }
      if (completion) {
        await beforeStatePreparation(read.snapshot);
        assertLeaseCurrent();
        const { writeConfigMachineStateAsync } =
          await import("../state/config-machine-state-async.js");
        try {
          await writeConfigMachineStateAsync(completion.key, completion.value, { env });
        } catch (error) {
          recordStartupMigrationWarnings([
            `Could not record webhook listener completion; startup will retry on the next boot: ${String(error)}`,
          ]);
        }
      }
    }
    const verification = await withPluginCache(
      read.pluginMetadataSnapshot
        ? getPluginMetadataSnapshotCache(read.pluginMetadataSnapshot)
        : getPluginCache(),
      () =>
        refreshStartupPluginQuarantine({
          cfg: read.snapshot.sourceConfig,
          env,
          measure,
          beforePersistentEffect: async () => {
            await beforeStatePreparation(read.snapshot);
            assertLeaseCurrent();
          },
        }),
    );
    setActiveDegradedPlugins(verification.quarantinedPlugins);
    recordStartupMigrationWarnings([
      ...readStartupStateWarnings(env),
      ...(verification.warnings ?? []),
      ...(verification.deferredPlugins ?? []).map(
        (plugin) => `Plugin "${plugin.pluginId}": ${plugin.reason}. Run \`${plugin.command}\`.`,
      ),
    ]);
    await beforeStatePreparation(read.snapshot);
    assertLeaseCurrent();
    return result(read);
  } finally {
    clearInterval(heartbeat);
    const acquiredLease = lease;
    if (acquiredLease) {
      await measureDoctorConfigPreflightStep("migration-lease-release", () =>
        acquiredLease.release(),
      );
    }
  }
}

function result(read: ConfigPreflightSnapshotRead) {
  const selection = read.databaseEngineSelection ?? getDatabaseEngineSelection();
  return {
    ...(selection ? { databaseEngineSelection: selection } : {}),
    snapshot: read.snapshot,
    baseConfig: read.snapshot.sourceConfig,
    ...(read.pluginMetadataSnapshot ? { pluginMetadataSnapshot: read.pluginMetadataSnapshot } : {}),
  };
}
