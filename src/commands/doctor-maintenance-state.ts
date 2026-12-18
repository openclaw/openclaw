import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { formatErrorMessage, toErrorObject } from "../infra/errors.js";
import { getStateDatabaseSchemaLease } from "../infra/gateway-state-owner.js";
import { createSqliteReadOnlyWorkerScope } from "../infra/sqlite-readonly-worker.js";
import type { AgentDatabaseMigrationTarget } from "../infra/state-migrations.media-persistence-targets.js";
import { runWithDoctorMigrationBackup } from "../infra/update-doctor-migration-attribution.js";
import { createUpdateDoctorDatabaseWriteCapture } from "../infra/update-doctor-result.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import {
  createOpenClawDatabaseMaintenanceScope,
  getOpenClawDatabaseMaintenanceScope,
  type OpenClawDatabaseMaintenanceScope,
} from "../state/openclaw-state-db-async-lifecycle.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../state/openclaw-state-db-cache.js";
import { isStatePostgres } from "../state/openclaw-state-db-engine.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { admitOpenClawMaintenanceLiveAuthorityReads } from "../state/openclaw-state-maintenance-context.js";
import { assertDoctorAgentLeaseAdmission } from "./doctor-agent-lease-refusal.js";
import { acquireDoctorGatewayMaintenanceOwner } from "./doctor-maintenance-foreground.js";
import { traceDoctorMaintenancePending } from "./doctor-maintenance-pending.js";
import type { DoctorMaintenanceParams } from "./doctor-maintenance-types.js";
import { captureFreshDoctorMigrationTables } from "./doctor-migration-backup.js";
import { sanitizeDoctorNote } from "./doctor/emit-notes.js";

export async function createDoctorMaintenanceState(options: {
  params: DoctorMaintenanceParams;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  deadline: () => number | undefined;
  assertCurrent?: () => void;
  assertReadCurrent: () => void;
  settle: <T>(operation: () => Promise<T>) => Promise<T>;
  warn: (message: string) => void;
}) {
  const { params, env, settle } = options;
  const { resolveLegacyStateConfigPath, resolvePendingLegacyStateDirMigrationPaths } =
    await import("../infra/state-migrations.state-dir.js");
  let resources: OpenClawDatabaseMaintenanceScope | undefined;
  let resourcesParent: OpenClawDatabaseMaintenanceScope | undefined;
  let inspections: ReturnType<typeof createSqliteReadOnlyWorkerScope> | undefined;
  let owner: Awaited<ReturnType<typeof acquireDoctorGatewayMaintenanceOwner>> | undefined;
  const runOwnerCheck = (check: () => void) =>
    resources ? resources.run(check) : owner!.run(check);
  const setOwner = (next: typeof owner) => {
    owner = next;
    params.lendPolicyCustody?.(
      next && {
        assertCurrent: (policy) =>
          getStateDatabaseSchemaLease(resolveOpenClawStateSqlitePath(selectedEnv))
            ? policy()
            : runOwnerCheck(() => next.assertCurrent(policy)),
      },
    );
  };
  const legacy = resolvePendingLegacyStateDirMigrationPaths({ env });
  let selectedEnv = legacy
    ? {
        ...env,
        OPENCLAW_STATE_DIR: legacy.source,
        OPENCLAW_CONFIG_PATH: resolveLegacyStateConfigPath(legacy.source),
      }
    : env;
  let captureAdmitted = false;
  let liveAuthorityReadsAdmitted = false;
  const capture =
    params.databaseWriteCapture ??
    createUpdateDoctorDatabaseWriteCapture(params.databaseGenerations, {
      env: selectedEnv,
      pluginOwners: params.databasePluginOwners,
      root: params.root ?? undefined,
      signal: options.signal,
      assertCurrent: () => owner!.assertCurrent(options.assertCurrent),
      warn: options.warn,
    });
  const closeResources = async (agentRoot?: string | null) => {
    const drainRoot =
      agentRoot === null
        ? undefined
        : (agentRoot ?? (resourcesParent ? undefined : resolveStateDir(selectedEnv)));
    const failures: unknown[] = [];
    const closeScope = async (close: () => Promise<void>, clear: () => void) => {
      try {
        await close();
        clear();
      } catch (error) {
        try {
          await close();
          clear();
          failures.push(error);
        } catch (retryError) {
          failures.push(
            new AggregateError([error, retryError], "Doctor maintenance resource cleanup failed.", {
              cause: retryError,
            }),
          );
        }
      }
    };
    const currentResources = resources;
    let resourcesClosed = currentResources === undefined;
    if (currentResources) {
      await closeScope(
        () =>
          currentResources.close(
            drainRoot === undefined
              ? undefined
              : async () => {
                  const { closeOpenClawAgentDatabasesAsync } =
                    await import("../state/openclaw-agent-db-lifecycle.js");
                  await closeOpenClawAgentDatabasesAsync(drainRoot);
                },
          ),
        () => {
          resourcesClosed = true;
        },
      );
    }
    const currentInspections = inspections;
    if (currentInspections) {
      await closeScope(
        () => currentInspections.close(),
        () => {
          inspections = undefined;
        },
      );
    }
    await closeScope(
      async () => {
        const { closeAuthProfileReadPool } =
          await import("../agents/auth-profiles/sqlite-read-pool.js");
        closeAuthProfileReadPool({ kind: "root", rootPath: resolveStateDir(selectedEnv) });
      },
      () => {
        if (resourcesClosed) {
          resources = undefined;
          resourcesParent = undefined;
        }
      },
    );
    if (failures.length > 0) {
      throw failures.length === 1
        ? failures[0]
        : new AggregateError(failures, "Doctor maintenance resource cleanup failed.");
    }
  };
  const settleCapture = async () => {
    if (owner && capture && captureAdmitted) {
      await settle(async () => {
        owner!.assertCurrent(options.assertCurrent);
        await capture.settle();
        owner!.assertCurrent(options.assertCurrent);
      });
      captureAdmitted = false;
    }
  };
  const enterResources = async (
    acquired: NonNullable<typeof owner>,
    assertAdmission?: () => void,
  ) => {
    setOwner(acquired);
    try {
      acquired.assertCurrent(options.assertCurrent);
      assertAdmission?.();
      resourcesParent = getOpenClawDatabaseMaintenanceScope();
      resources = createOpenClawDatabaseMaintenanceScope({
        schemaMaintenance: true,
        sqliteIntegrityCheck: params.integrityCheck,
        assertDatabaseAccess: acquired.assertDatabaseAccess,
        assertOwnerCurrent: (access) => {
          acquired.assertCurrent(() => {
            options.assertCurrent?.();
            options.assertReadCurrent();
          }, access);
        },
      });
      if (liveAuthorityReadsAdmitted) {
        resources.run(() =>
          admitOpenClawMaintenanceLiveAuthorityReads(resolveOpenClawStateSqlitePath(selectedEnv)),
        );
      }
      inspections = createSqliteReadOnlyWorkerScope({
        signal: options.signal,
        deadlineOwnedByCaller: false,
      });
    } catch (error) {
      await acquired.release();
      setOwner(undefined);
      throw error;
    }
    if (capture && !captureAdmitted) {
      await settle(async () => {
        await resources!.run(() => capture.admit());
        acquired.assertCurrent(options.assertCurrent);
      });
      captureAdmitted = true;
    }
  };
  const assertOwnerCurrent = (databasePath?: string) => {
    runOwnerCheck(() => {
      owner!.assertCurrent(resources ? undefined : options.assertCurrent);
      if (databasePath !== undefined) {
        owner!.assertDatabaseAccess(databasePath);
      }
    });
  };
  const runWithClosedStateDb = async <T>(
    stateDirForClose: string | null,
    label: string,
    run: (databasePath: string) => Promise<T>,
  ): Promise<T> => {
    const databasePath = resolveOpenClawStateSqlitePath(selectedEnv);
    await closeResources(stateDirForClose);
    let operationError: Error | undefined;
    let result: T | undefined;
    try {
      result = await owner!.run(async () => {
        // Agent admission writes through shared state; retain that owner after drainage.
        await closeOpenClawStateDatabaseByPathAsync(databasePath);
        await assertDoctorAgentLeaseAdmission(selectedEnv, options.signal);
        return run(databasePath);
      });
    } catch (error) {
      operationError = toErrorObject(error, `${label} failed.`);
    }
    // Keep the original write-capture baseline until final maintenance release;
    // restoration and update receipts use a fresh scope for any new file identity.
    try {
      await enterResources(owner!);
    } catch (error) {
      if (operationError !== undefined) {
        throw new AggregateError(
          [operationError, error],
          `${label} and maintenance scope restoration failed.`,
          { cause: error },
        );
      }
      throw error;
    }
    if (operationError !== undefined) {
      throw operationError;
    }
    return result!;
  };
  const state = {
    get env() {
      return selectedEnv;
    },
    get owner() {
      return owner;
    },
    get resources() {
      return resources;
    },
    get receipt() {
      return owner ? undefined : capture?.receipt;
    },
    run<T>(operation: () => T): T {
      return resources!.run(() =>
        inspections!.run(() =>
          runWithDoctorMigrationBackup(captureFreshDoctorMigrationTables, () =>
            capture ? capture.run(operation) : operation(),
          ),
        ),
      );
    },
    async acquire(assertAdmission?: () => void) {
      assertAdmission?.();
      if (resources) {
        return;
      }
      if (legacy && selectedEnv !== env && !fs.lstatSync(legacy.source).isDirectory()) {
        throw new Error(
          `Legacy state path is not a directory: ${legacy.source}; move it manually before rerunning Doctor.`,
        );
      }
      const acquired = await acquireDoctorGatewayMaintenanceOwner(
        path.resolve(resolveOpenClawStateSqlitePath(selectedEnv)),
        selectedEnv,
        {
          ...params,
          assertCurrent: options.assertCurrent,
          assertAdmission,
          deadlineMs: options.deadline(),
          signal: options.signal,
        },
      );
      await enterResources(acquired, assertAdmission);
    },
    async prepareRepair(assertAdmission?: () => void) {
      assertAdmission?.();
      const beforeStateMutation = params.beforeStateMutation;
      if (beforeStateMutation) {
        await resources!.run(() =>
          beforeStateMutation({ env: selectedEnv, signal: options.signal }),
        );
        assertAdmission?.();
        resources!.assertAdmission();
      }
      if (!capture || isStatePostgres()) {
        resources!.run(() =>
          admitOpenClawMaintenanceLiveAuthorityReads(resolveOpenClawStateSqlitePath(selectedEnv)),
        );
        liveAuthorityReadsAdmitted = true;
      }
      await traceDoctorMaintenancePending("legacy-state-dir", () =>
        resolvePendingLegacyStateDirMigrationPaths({ env }) ? "work" : "none",
      );
      const { prepareLegacyStateDirMigration } =
        await import("../infra/state-migrations.state-dir.js");
      const pending = resolvePendingLegacyStateDirMigrationPaths({ env });
      const sourceDir = resolveStateDir(selectedEnv);
      if (!legacy) {
        return;
      }
      if (!pending || path.resolve(sourceDir) !== path.resolve(pending.source)) {
        throw new Error(
          `State directory selection changed before moving ${legacy.source} to ${legacy.target}; leave both paths unchanged and reconcile them manually before rerunning Doctor.`,
        );
      }
      owner!.assertCurrent(options.assertCurrent);
      const sourceDatabase = resolveOpenClawStateSqlitePath(selectedEnv);
      await closeResources(sourceDir);
      await owner!.run(() => closeOpenClawStateDatabaseByPathAsync(sourceDatabase));
      await settleCapture();
      await owner!.release();
      setOwner(undefined);
      options.assertCurrent?.();
      assertAdmission?.();
      const migration = prepareLegacyStateDirMigration({ env });
      if (migration && !migration.result.migrated) {
        throw new Error(migration.result.warnings.join("\n"));
      }
      selectedEnv = env;
      await state.acquire(assertAdmission);
      if (migration) {
        const { loadDotEnv } = await import("../infra/dotenv.js");
        loadDotEnv();
        const result = migration.result;
        for (const change of [...result.changes, ...(result.notices ?? [])]) {
          params.runtime.log(sanitizeDoctorNote(change));
        }
        for (const warning of result.warnings) {
          options.warn(sanitizeDoctorNote(warning));
        }
      }
    },
    async repairSqliteNoCow(paths: readonly string[]) {
      if (paths.length === 0) {
        return { changes: [], warnings: [] };
      }
      const { repairDoctorSqliteNoCow } = await import("./doctor-sqlite-nocow.js");
      const { closeAgentDatabaseReaders } = await import("../state/openclaw-agent-db-readers.js");
      const stateDir = resolveStateDir(selectedEnv);
      assertOwnerCurrent();
      return runWithClosedStateDb(stateDir, "SQLite NOCOW repair", async (databasePath) => {
        const readerWarnings = await closeAgentDatabaseReaders(paths).then(
          () => [],
          (error: unknown) => [
            `Retained agent database readers could not be closed before NOCOW repair: ${formatErrorMessage(error)}`,
          ],
        );
        const result = await repairDoctorSqliteNoCow({
          paths,
          stateDir,
          env: selectedEnv,
          log: (message) => params.runtime.log(sanitizeDoctorNote(message)),
          assertCurrent: () => assertOwnerCurrent(databasePath),
        });
        return { ...result, warnings: [...readerWarnings, ...result.warnings] };
      });
    },
    async enableSqliteReclamation(agents: readonly AgentDatabaseMigrationTarget[]) {
      const { enableDoctorSqliteReclamation } = await import("./doctor-sqlite-reclamation.js");
      const { closeOpenClawAgentDatabaseByPathAsync } =
        await import("../state/openclaw-agent-db-lifecycle.js");
      options.signal.throwIfAborted();
      assertOwnerCurrent();
      await resources!.run(async () => {
        for (const agent of agents) {
          await closeOpenClawAgentDatabaseByPathAsync(agent.path, agent.agentId);
        }
      });
      return runWithClosedStateDb(null, "SQLite reclamation", (databasePath) =>
        enableDoctorSqliteReclamation({
          env: selectedEnv,
          agents,
          signal: options.signal,
          assertCurrent: () => assertOwnerCurrent(databasePath),
          log: params.runtime.log,
        }),
      );
    },
    async release(): Promise<Error | undefined> {
      const failures: unknown[] = [];
      try {
        await closeResources();
      } catch (error) {
        if (hasCommandProcessCleanupError(error) || resources || inspections) {
          throw error;
        }
        failures.push(error);
      }
      try {
        await settleCapture();
      } catch (error) {
        if (hasCommandProcessCleanupError(error)) {
          throw error;
        }
        failures.push(error);
      }
      try {
        await owner?.release();
        setOwner(undefined);
      } catch (error) {
        failures.push(error);
      }
      if (failures.length === 0) {
        return undefined;
      }
      return failures.length === 1
        ? toErrorObject(failures[0], "Doctor maintenance state cleanup failed.")
        : new AggregateError(failures, "Doctor maintenance state cleanup failed.");
    },
  };
  return state;
}
