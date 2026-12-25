import fs from "node:fs/promises";
import type { LegacyConfigUpdatePlan } from "../../commands/doctor/legacy-config-repair.js";
import { acquireGatewayStateOwner } from "../../infra/gateway-state-owner.js";
import { compareSemverStrings } from "../../infra/npm-registry-spec.js";
import { hasNodeErrorCode } from "../../infra/path-guards.js";
import { SQLITE_SIDECAR_SUFFIXES } from "../../infra/sqlite-files.js";
import { withUpdateStateCorruptionContext } from "../../infra/state-repair-message.js";
import type { UpdateCandidateAdmissionResult } from "../../infra/update-candidate-admission.js";
import { assertUpdateRecoveryAdmission } from "../../infra/update-run-recovery-admission.js";
import { isFailedUpdateStep } from "../../infra/update-run-step.js";
import type { OpenClawSchemaVersions } from "../../state/openclaw-schema-versions.js";
import { createOpenClawDatabaseMaintenanceScope } from "../../state/openclaw-state-db-async-lifecycle.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { assertOpenClawStateWriteAllowedAtPath } from "../../state/openclaw-state-ownership-preflight.js";
import {
  requestUpdateDowngradeConfirmation,
  UpdatePreMutationError,
  type UpdateCommandOptions,
} from "./shared.js";
import type { UpdateCommandExecutor } from "./update-command-executor.js";
import type { UpdateInitializationAdmission } from "./update-command-initialization-types.js";
import type { StagedPackageInstallUpdate } from "./update-command-package.js";
import { runPackageUpdateDoctor } from "./update-command-package.js";
import { UnreportedUpdateAdmissionOutcome } from "./update-command-result.js";
import type { resolveUpdateCommandTarget } from "./update-command-target.js";

export type UpdateTargetSelection =
  | {
      target: NonNullable<Awaited<ReturnType<typeof resolveUpdateCommandTarget>>>;
      refusal?: never;
    }
  | { target?: never; refusal: UnreportedUpdateAdmissionOutcome };

export type InitializedUpdate = UpdateInitializationAdmission &
  UpdateTargetSelection & {
    executor: UpdateCommandExecutor;
    registerRun: (
      run: NonNullable<UpdateCommandOptions["run"]>,
      disposePresentation: () => void,
    ) => Promise<void>;
    stagedPackage?: StagedPackageInstallUpdate;
    candidateAdmission?: UpdateCandidateAdmissionResult;
    downgradeConfirmed?: boolean;
    callerLegacyConfigPlan?: LegacyConfigUpdatePlan;
  };

export async function confirmFreshUpdateDowngrade(params: {
  target: NonNullable<InitializedUpdate["target"]>;
  opts: UpdateCommandOptions;
  controlPlaneUpdateSentinelMeta: ConstructorParameters<
    typeof UnreportedUpdateAdmissionOutcome
  >[0]["controlPlaneUpdateSentinelMeta"];
}): Promise<void> {
  const { target, opts } = params;
  if (!target.downgradeRisk || opts.yes) {
    return;
  }
  const decision = await requestUpdateDowngradeConfirmation({
    json: Boolean(opts.json),
    currentVersion: target.currentVersion,
    targetVersion: target.targetVersion,
    tag: target.tag,
  });
  if (decision === "confirmed") {
    return;
  }
  throw new UnreportedUpdateAdmissionOutcome(
    {
      root: target.root,
      mode: target.mode,
      installKind: target.updateInstallKind,
      opts,
      controlPlaneUpdateSentinelMeta: params.controlPlaneUpdateSentinelMeta,
      reason: decision === "cancelled" ? "cancelled" : "downgrade-confirmation-required",
      message:
        decision === "cancelled"
          ? "Update cancelled."
          : "Downgrade confirmation required.\nDowngrading can break configuration. Re-run in a TTY to confirm.",
    },
    { exitCode: decision === "cancelled" ? 0 : 1 },
  );
}

export async function withUpdateInitializationCleanup<T>(
  operation: () => Promise<T>,
  cleanup: () => void | Promise<void>,
): Promise<T> {
  let result: T;
  try {
    result = await operation();
  } catch (error) {
    try {
      await cleanup();
    } catch (cleanupError) {
      if (cleanupError === error) {
        throw error;
      }
      throw new AggregateError([error, cleanupError], "Update initialization and cleanup failed", {
        cause: cleanupError,
      });
    }
    throw error;
  }
  await cleanup();
  return result;
}

export async function updateStateNeedsInitialization(env: NodeJS.ProcessEnv): Promise<boolean> {
  await assertUpdateRecoveryAdmission({ env });
  const databasePath = resolveOpenClawStateSqlitePath(env);
  await withUpdateStateCorruptionContext(databasePath, () =>
    assertOpenClawStateWriteAllowedAtPath({ databasePath, env, recoverOrphanedSidecars: false }),
  );
  try {
    await fs.lstat(databasePath);
    return false;
  } catch (error) {
    if (!hasNodeErrorCode(error, "ENOENT")) {
      throw error;
    }
  }
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    try {
      await fs.lstat(`${databasePath}${suffix}`);
    } catch (error) {
      if (hasNodeErrorCode(error, "ENOENT")) {
        continue;
      }
      throw error;
    }
    throw new UpdatePreMutationError(
      "target-state-initialization",
      "The state database is missing but SQLite sidecars remain. Preserve the database family and restore its main file before updating.",
    );
  }
  return true;
}

export function acquireLegacyUpdateInitializationFence(params: {
  env: NodeJS.ProcessEnv;
  targetVersion: string;
  targetSchemas: OpenClawSchemaVersions;
}) {
  const databasePath = resolveOpenClawStateSqlitePath(params.env);
  const comparison = compareSemverStrings(params.targetVersion, "2026.7.1");
  if (params.targetSchemas.state !== 1 || comparison === null || comparison > 0) {
    return undefined;
  }
  const owner = acquireGatewayStateOwner({ databasePath });
  const maintenance = createOpenClawDatabaseMaintenanceScope({
    schemaMaintenance: true,
    assertOwnerCurrent: owner.assertCurrent,
    assertDatabaseAccess: owner.assertDatabaseAccess,
  });
  return {
    assertCurrent: owner.assertCurrent,
    run: <T>(operation: () => T) => maintenance.run(operation),
    async release() {
      await maintenance.close();
      owner.release();
    },
  };
}

export async function initializeUpdateStateFromTarget(
  params: Parameters<typeof runPackageUpdateDoctor>[0] & {
    env: NodeJS.ProcessEnv;
    assertCurrent: () => void;
    checkSchemas: (phase?: "before" | "after") => Promise<void>;
  },
): Promise<void> {
  await params.checkSchemas("before");
  params.assertCurrent();
  await updateStateNeedsInitialization(params.env);
  params.assertCurrent();
  const result = await runPackageUpdateDoctor({ ...params, managedServiceEnv: params.env });
  params.assertCurrent();
  await params.checkSchemas("after");
  if (!result || isFailedUpdateStep(result)) {
    throw new UpdatePreMutationError(
      "target-state-initialization",
      result?.stderrTail ?? "The selected release could not initialize its state database.",
    );
  }
  if (await updateStateNeedsInitialization(params.env)) {
    throw new UpdatePreMutationError(
      "target-state-initialization",
      "The selected release did not initialize a compatible state database.",
    );
  }
}
