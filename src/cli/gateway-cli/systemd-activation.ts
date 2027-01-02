import { prepareDoctorDatabasePreflight } from "../../commands/doctor-database-preflight.js";
import { acquireWithWait } from "../../infra/acquire-with-wait.js";
import { collectNestedErrorCandidates } from "../../infra/error-graph-internal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { GATEWAY_LIFECYCLE_LOCK_TIMEOUT_MS } from "../../infra/gateway-lock.js";
import {
  findStartupMaintenanceRequiredError,
  StartupMaintenanceRequiredError,
} from "../../infra/startup-maintenance-required.js";
import { DoctorMaintenanceRefusalError } from "../../infra/update-doctor-result.js";
import type { RuntimeEnv } from "../../runtime.js";
import { isAgentDatabaseCorruptionRefusal } from "../../state/agent-database-admission.js";
import { OpenClawDatabaseSchemaPreflightError } from "../../state/openclaw-database-preflight.messages.js";
import type { OpenClawDatabaseSchemaPreflight } from "../../state/openclaw-database-preflight.types.js";
import { isOpenClawStateWriteContentionError } from "../../state/openclaw-state-ownership.js";
import { readOwnGatewayServiceCommand } from "../run-main-service-installation.js";

const ACTIVATION_CONTENTION_RETRY_MS = 5_000;

function isTransientStateContention(error: unknown): boolean {
  const causes = collectNestedErrorCandidates(error);
  if (
    causes.some(
      (cause) =>
        cause instanceof DoctorMaintenanceRefusalError && cause.refusal.kind !== "deferred",
    )
  ) {
    return false;
  }
  return causes.some(
    (cause) =>
      isOpenClawStateWriteContentionError(cause) ||
      (cause instanceof DoctorMaintenanceRefusalError &&
        cause.refusal.kind === "deferred" &&
        cause.refusal.reason === "agent-database-in-use"),
  );
}

function assertRepairable(schemas: OpenClawDatabaseSchemaPreflight): void {
  const problems = [
    ...schemas.indeterminate.map((entry) => `${entry.path}: ${entry.reason}`),
    ...(schemas.agentRefusals ?? [])
      .filter((entry) => !isAgentDatabaseCorruptionRefusal(entry))
      .map((entry) => entry.reason),
  ];
  if (problems.length) {
    throw new StartupMaintenanceRequiredError(
      "state-migrations",
      `Systemd activation left unverifiable state unchanged. Run openclaw doctor to inspect it.\n${problems.join("\n")}`,
    );
  }
}

export async function prepareSystemdGatewayActivation(params: {
  runtime: RuntimeEnv;
  beforeStatePreparation: () => Promise<boolean>;
}): Promise<boolean> {
  if (
    process.platform !== "linux" ||
    process.env.OPENCLAW_SERVICE_MARKER !== "openclaw" ||
    process.env.OPENCLAW_SERVICE_KIND !== "gateway" ||
    !(await readOwnGatewayServiceCommand(process.env))
  ) {
    return false;
  }
  try {
    // Doctor refuses any newer schema; ordinary startup admits one whose reader floor this
    // build supports (a rolled-back update trial) and refuses the rest itself.
    const initial = await prepareDoctorDatabasePreflight({ skipCorruptAgentStores: true }).catch(
      (error: unknown) => {
        if (error instanceof OpenClawDatabaseSchemaPreflightError) {
          return undefined;
        }
        throw error;
      },
    );
    if (!initial) {
      return false;
    }
    if (!initial.pendingMigrations?.length) {
      return initial.indeterminate.length === 0 && !initial.agentRefusals?.length;
    }
    assertRepairable(initial);
    if (!(await params.beforeStatePreparation())) {
      throw new Error("Systemd activation config changed before repair; retry startup.");
    }
    params.runtime.log("Systemd activation: backing up and migrating older OpenClaw databases.");
    const { beginDoctorMaintenance } = await import("../../commands/doctor-maintenance.js");
    let announcedWait = false;
    const maintenance = await acquireWithWait({
      acquire: async () => {
        const owner = await beginDoctorMaintenance({
          root: null,
          options: { repair: true, nonInteractive: true },
          runtime: params.runtime,
          waitForMaintenance: true,
        });
        if (!owner) {
          throw new Error("Systemd activation requires Doctor maintenance ownership.");
        }
        return owner;
      },
      shouldRetry: (error) => {
        const retry = isTransientStateContention(error);
        if (retry && !announcedWait) {
          announcedWait = true;
          params.runtime.log(
            "Systemd activation: OpenClaw state is busy; waiting for it to be released.",
          );
        }
        return retry;
      },
      deadlineMs: performance.now() + GATEWAY_LIFECYCLE_LOCK_TIMEOUT_MS,
      pollIntervalMs: ACTIVATION_CONTENTION_RETRY_MS,
    });
    try {
      return await maintenance.run(async () => {
        const schemas = await prepareDoctorDatabasePreflight({ skipCorruptAgentStores: true });
        assertRepairable(schemas);
        const allStoresAvailable = !schemas.agentRefusals?.length;
        if (!schemas.pendingMigrations?.length) {
          return allStoresAvailable;
        }
        if (!(await params.beforeStatePreparation())) {
          throw new Error("Systemd activation config changed before repair; retry startup.");
        }
        const discovery = schemas.agentDatabaseMigrationDiscovery;
        const targets = discovery?.discovery.schemaTargets ?? [];
        const { prepareDoctorDatabaseMigrations } =
          await import("../../commands/doctor-schema-migrations.js");
        const report = (result: { changes: string[]; warnings: string[]; failure?: unknown }) => {
          for (const change of result.changes) {
            params.runtime.log(change);
          }
          for (const warning of result.warnings) {
            params.runtime.error(warning);
          }
          if (isTransientStateContention(result.failure)) {
            throw result.failure;
          }
          return result.failure === undefined && result.warnings.length === 0;
        };
        const prepared = await prepareDoctorDatabaseMigrations({
          env: process.env,
          databasePaths: targets.map((target) => target.path),
          agentDatabaseTargets: targets,
          pendingDatabasePaths: schemas.pendingMigrations.map((entry) => entry.path),
          pendingMigrations: schemas.pendingMigrations,
        });
        const versionMigrationsSettled = report(prepared);
        if (discovery) {
          discovery.versionMigrations = prepared.versionMigrations;
        }
        const { prepareOpenClawStateDatabaseSchema } =
          await import("../../state/openclaw-state-db.js");
        const { migrateLegacyMediaPersistence } =
          await import("../../infra/state-migrations.media-persistence.js");
        const stateSchemaSettled = report(
          await prepareOpenClawStateDatabaseSchema({ env: process.env }, "doctor"),
        );
        const mediaSettled = report(
          await migrateLegacyMediaPersistence({ env: process.env, preparedDiscovery: discovery }),
        );
        return allStoresAvailable && versionMigrationsSettled && stateSchemaSettled && mediaSettled;
      });
    } finally {
      await maintenance.release();
    }
  } catch (error) {
    if (findStartupMaintenanceRequiredError(error)) {
      throw error;
    }
    if (isTransientStateContention(error)) {
      params.runtime.error(
        `Systemd activation: OpenClaw state is still busy; exiting so systemd retries. ${formatErrorMessage(error)}`,
      );
      throw error;
    }
    throw new StartupMaintenanceRequiredError(
      "state-migrations",
      `Systemd activation repair failed: ${formatErrorMessage(error)}`,
      { cause: error },
    );
  }
}
