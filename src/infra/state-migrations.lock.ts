import { existsSync } from "node:fs";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { closeOpenClawStateDatabaseWorkersByPathAsync } from "../state/openclaw-state-db-cache.js";
import { openOpenClawStateDatabaseForDoctor } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { formatErrorMessage } from "./errors.js";
import { formatGatewayLockFailure } from "./gateway-lock-diagnostics.js";
import { acquireGatewayLock } from "./gateway-lock.js";
import type { MigrationMessages } from "./state-migrations.types.js";
import { hasUpdateDoctorMigrationCapture } from "./update-doctor-migration-context.js";
import { Utf8InputError } from "./utf8-input.js";

type LegacyMigrationStateLockOptions = {
  stateDir: string;
  env?: NodeJS.ProcessEnv;
  label: string;
  releaseLabel: string;
  errorLabel?: string;
  retryGuidance?: string;
  formatAcquireError?: (error: unknown) => string;
  beforeRelease?: () => void | Promise<void>;
  run: (env: NodeJS.ProcessEnv) => Promise<MigrationMessages>;
};

export async function withLegacyMigrationStateLock(
  options: LegacyMigrationStateLockOptions,
): Promise<MigrationMessages> {
  const env = { ...(options.env ?? process.env), OPENCLAW_STATE_DIR: options.stateDir };
  let lock: Awaited<ReturnType<typeof acquireGatewayLock>>;
  try {
    lock = await acquireGatewayLock({
      allowInTests: true,
      env,
      pollIntervalMs: 25,
      role: "sqlite-maintenance",
      timeoutMs: resolveTimeoutMs("infra.state-migrations-lock.legacy-migration-state-lock", 250),
    });
  } catch (error) {
    const detail = options.formatAcquireError?.(error) ?? formatGatewayLockFailure(error);
    const guidance =
      options.retryGuidance ?? "Resolve the lock failure, then run `openclaw doctor --fix` again.";
    return {
      changes: [],
      warnings: [`Failed migrating ${options.label}: ${detail}. ${guidance}`],
    };
  }
  if (!lock) {
    return {
      changes: [],
      warnings: [`Failed migrating ${options.label}: exclusive state ownership unavailable.`],
    };
  }

  let result: MigrationMessages = { changes: [], warnings: [] };
  let releaseError: unknown;
  try {
    result = await lock.run(async () => {
      const statePath = resolveOpenClawStateSqlitePath(env);
      if (hasUpdateDoctorMigrationCapture() && existsSync(statePath)) {
        await closeOpenClawStateDatabaseWorkersByPathAsync(statePath);
        lock.assertCurrent();
        await openOpenClawStateDatabaseForDoctor({ env });
        lock.assertCurrent();
      }
      return options.run(env);
    });
  } catch (error) {
    if (!options.errorLabel) {
      throw error;
    }
    result.warnings.push(`${options.errorLabel}: ${String(error)}`);
    if (error instanceof Utf8InputError) {
      result.warningDisposition = "recoverable";
    }
  } finally {
    try {
      await lock.run(() => options.beforeRelease?.());
    } catch (error) {
      releaseError = error;
    }
    try {
      await lock.release();
    } catch (error) {
      releaseError ??= error;
    }
  }
  if (releaseError) {
    delete result.warningDisposition;
    result.warnings.push(
      `${options.releaseLabel} migration lock release failed: ${formatErrorMessage(releaseError)}`,
    );
  }
  return result;
}
