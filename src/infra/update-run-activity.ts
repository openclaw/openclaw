import fs from "node:fs";
import path from "node:path";
import { formatCliCommand } from "../cli/command-format.js";
import { resolveLauncherConfig } from "../update/launcher-config.js";
import type { Trial } from "../update/store.js";
import { hasErrnoCode } from "./errno.js";
import type { GitReleaseTrial } from "./git-release-launcher.js";
import {
  GIT_RELEASE_TRIAL,
  gitReleaseSlot,
  resolveGitReleaseLauncherForEntrypoint,
  resolveGitReleasePrefix,
  resolveServingGitReleasePrefix,
} from "./git-release-paths.js";
import { JsonFileReadError, readJsonSync, tryReadJsonObjectSync } from "./json-files.js";
import { resolveOpenClawPackageRootSync } from "./openclaw-root.js";
import {
  inspectUpdateRunDriver,
  sameUpdateRunDriver,
  toUpdateRunDriver,
  type UpdateRunDriver,
} from "./update-run-driver.js";
import {
  isExpiredLegacyUpdateRun,
  LEGACY_UPDATE_RUN_EXPIRED_REASON,
} from "./update-run-legacy-expiry.js";
import {
  isAbandonedUpdateRun,
  isAcknowledgedAbandonedUpdateRun,
  type UpdateRunRecord,
} from "./update-run-record.js";
import { ABANDONED_UPDATE_RUN_MS } from "./update-run-timeouts.js";

export function updateRunLastActivity(record: UpdateRunRecord): number {
  return Math.max(
    record.updatedAtMs,
    ...record.steps.flatMap((step) => [step.startedAtMs ?? 0, step.endedAtMs ?? 0]),
  );
}

function matchesUpdateRunId(record: Pick<UpdateRunRecord, "runId">, runId: unknown): boolean {
  return record.runId === runId;
}

function hasRecordedUpdateRunDriver({ origin }: UpdateRunRecord): boolean {
  return Boolean(origin.driver || origin.previousDrivers?.length);
}

function hasUnrecordedUpdateRunDriver(record: UpdateRunRecord): boolean {
  return record.steps.some((step) => step.step === "driver:identity-unavailable");
}

export function isUpdateRunContinuationCandidate(
  record: UpdateRunRecord,
  inheritedRunId: string | undefined,
): boolean {
  return (
    matchesUpdateRunId(record, inheritedRunId?.trim()) && !hasUnrecordedUpdateRunDriver(record)
  );
}

export function isStaleIdentitylessUpdateRun(record: UpdateRunRecord): boolean {
  return (
    record.status === "running" &&
    !hasRecordedUpdateRunDriver(record) &&
    Date.now() - updateRunLastActivity(record) > ABANDONED_UPDATE_RUN_MS
  );
}

export function recordedUpdateRunDrivers(record: UpdateRunRecord): UpdateRunDriver[] {
  return [
    ...(record.origin.driver ? [record.origin.driver] : []),
    ...(record.origin.previousDrivers ?? []),
  ].map(toUpdateRunDriver);
}

function releaseTrialPath(prefix = resolveGitReleasePrefix()) {
  return path.join(prefix, "releases", GIT_RELEASE_TRIAL);
}

function servingTrialPrefix() {
  const launcher = process.argv[1] && resolveGitReleaseLauncherForEntrypoint(process.argv[1]);
  if (launcher) {
    return path.dirname(launcher);
  }
  const root = resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url });
  return (root && resolveServingGitReleasePrefix(root)) ?? resolveGitReleasePrefix();
}

function canonical(file: string) {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return path.resolve(file);
  }
}

function previousReleaseSelected(prefix: string, previous: string) {
  try {
    return (
      fs.realpathSync.native(gitReleaseSlot(prefix)) ===
      fs.realpathSync.native(path.resolve(prefix, previous))
    );
  } catch {
    return false;
  }
}

function migrationTrial(prefix: string, scope: "database" | "process" | "launcher") {
  let trial: Trial | GitReleaseTrial;
  try {
    trial = readJsonSync<Trial | GitReleaseTrial>(releaseTrialPath(prefix));
  } catch (error) {
    if (error instanceof JsonFileReadError && hasErrnoCode(error.cause, "ENOENT")) {
      return undefined;
    }
    throw error;
  }
  if ("phase" in trial && (trial.phase === "committed" || trial.phase === "rolled-back")) {
    return undefined;
  }
  const pending = "phase" in trial ? trial.phase === "pending" : trial.pending;
  if (pending && previousReleaseSelected(prefix, trial.previous)) {
    return undefined;
  }
  if (scope !== "database" && trial.config) {
    const selection = resolveLauncherConfig();
    if (
      selection &&
      canonical(selection.config) !== canonical(trial.config) &&
      canonical(selection.stateDir) !== canonical(path.dirname(prefix))
    ) {
      return undefined;
    }
  }
  if (scope === "launcher" && "phase" in trial && trial.phase === "trial") {
    return { prefix, runId: trial.runId };
  }
  throw new Error(
    "Release trial is not settled. Start the Gateway to finish activation or rollback, then retry the database operation.",
  );
}

export function assertReleaseTrialSettledForMigration(stateDir?: string): void {
  const owner = stateDir && resolveGitReleasePrefix({ OPENCLAW_STATE_DIR: stateDir });
  if (owner) {
    migrationTrial(owner, "database");
  }
  const serving = servingTrialPrefix();
  if (serving !== owner) {
    migrationTrial(serving, "process");
  }
}

export function pendingReleaseTrial(signal: AbortSignal) {
  const managed = process.env.OPENCLAW_LAUNCHER_IPC === "1" && typeof process.send === "function";
  const active = migrationTrial(servingTrialPrefix(), managed ? "launcher" : "process");
  if (!active) {
    return undefined;
  }
  return import("../update/store.js").then(({ launcherTrial }) => {
    const committed = launcherTrial({ signal, prefix: active.prefix }).then((trial) => {
      if (
        trial?.phase !== "committed" ||
        trial.outcome?.status !== "succeeded" ||
        !matchesUpdateRunId(active, trial.runId)
      ) {
        throw new Error("Release trial did not commit; retry after the Gateway restarts.");
      }
    });
    void committed.catch(() => {});
    return { committed };
  });
}

export function isPendingUpdateRunActivation(record: UpdateRunRecord): boolean {
  if (record.phase !== "activating" || hasRecordedUpdateRunDriver(record)) {
    return false;
  }
  const trial = tryReadJsonObjectSync(releaseTrialPath());
  return trial?.phase === "pending" && matchesUpdateRunId(record, trial.runId);
}

function pendingActivationGuidance(record: UpdateRunRecord): string | undefined {
  const run = (command: string) => `\`${formatCliCommand(`openclaw ${command}`)}\``;
  return isPendingUpdateRunActivation(record)
    ? `prepared and waiting for the next Gateway start; activate it with ${run("gateway start")} (${run("gateway restart")} if the Gateway is running, ${run("gateway run")} without a Gateway service); if the new version cannot start, the previous version is restored. A node-only host never starts it; run ${run("update")} there instead`
    : undefined;
}

export function formatUpdateRunOwnership(record: UpdateRunRecord): string {
  const pending = pendingActivationGuidance(record);
  if (pending) {
    return `Update ${record.runId}: ${pending}.`;
  }
  const now = Date.now();
  const age = (at: number) => `${Math.max(0, Math.floor((now - at) / 1_000))}s`;
  const drivers = recordedUpdateRunDrivers(record);
  const owners = drivers.length
    ? drivers
        .map((driver) => {
          const observed = inspectUpdateRunDriver(driver);
          return `driver PID ${driver.pid} on ${driver.host}, liveness: ${observed === "unknown" ? "not observed" : observed}`;
        })
        .join("; ")
    : "driver PID and host not recorded, liveness: not observed";
  const activity = updateRunLastActivity(record);
  const unrecorded = hasUnrecordedUpdateRunDriver(record)
    ? "; unrecorded adopter: PID and host not recorded, liveness: not observed"
    : "";
  return `Update ${record.runId} remains recorded as running (${record.phase}); ${owners}${unrecorded}; started ${new Date(record.createdAtMs).toISOString()} (age ${age(record.createdAtMs)}), last activity ${new Date(activity).toISOString()} (age ${age(activity)}). Repair could not verify that the recorded update work stopped; it did not assume the update resumed. Check each named host or supervisor: this host cannot safely determine liveness when a driver is shown as "not observed". If a driver is active, wait for it or stop it through its owning host or supervisor. If this is the same machine after a rename, restore its recorded hostname before retrying \`openclaw update repair\`; otherwise contact support.`;
}

export function isFreshUnacknowledgedAbandonedUpdateRun(record: UpdateRunRecord): boolean {
  return (
    isAbandonedUpdateRun(record) &&
    record.finishedAtMs !== null &&
    record.finishedAtMs <= Date.now() &&
    Date.now() - record.finishedAtMs <= ABANDONED_UPDATE_RUN_MS &&
    !isAcknowledgedAbandonedUpdateRun(record)
  );
}

export function inspectUpdateRunAbandonment(
  record: UpdateRunRecord,
  input: { explicit?: boolean; exclusiveRepair?: boolean } = {},
): string | undefined {
  return record.status === "running" ? inspectUpdateRunDriverAbandonment(record, input) : undefined;
}

export function inspectUpdateRunDriverAbandonment(
  record: UpdateRunRecord,
  input: { explicit?: boolean; exclusiveRepair?: boolean },
): string | undefined {
  if (isExpiredLegacyUpdateRun(record)) {
    return LEGACY_UPDATE_RUN_EXPIRED_REASON;
  }
  const identityUnavailable = hasUnrecordedUpdateRunDriver(record);
  if (!input.explicit && identityUnavailable) {
    return undefined;
  }
  let drivers = recordedUpdateRunDrivers(record);
  const handoff = record.origin.managedHandoff;
  if (handoff) {
    drivers = [
      handoff.helper,
      ...drivers.filter(
        (driver) =>
          !sameUpdateRunDriver(driver, handoff.parent) &&
          !sameUpdateRunDriver(driver, handoff.helper),
      ),
    ];
  }
  const requiresInactivity = !drivers.length || identityUnavailable;
  if (requiresInactivity && Date.now() - updateRunLastActivity(record) <= ABANDONED_UPDATE_RUN_MS) {
    return undefined;
  }
  if (drivers.length) {
    if (drivers.every((driver) => inspectUpdateRunDriver(driver) === "dead")) {
      return handoff ? "handoff-terminated" : "inactive-driver-dead";
    }
    if (
      input.exclusiveRepair &&
      !identityUnavailable &&
      drivers.every((driver) => inspectUpdateRunDriver(driver) !== "alive")
    ) {
      return "exclusive-repair-ownership";
    }
    return undefined;
  }
  return input.explicit ? "operator-reconciled-inactive-run" : undefined;
}

export function staleUpdateRunGuidance(record: UpdateRunRecord): string | undefined {
  return isStaleIdentitylessUpdateRun(record)
    ? (pendingActivationGuidance(record) ??
        `no activity since ${new Date(updateRunLastActivity(record)).toISOString()}; if no update is running, run \`openclaw update repair\` or start a new \`openclaw update\``)
    : undefined;
}

const POST_CORE_PHASES = new Set(["activating", "restarting", "verifying"]);

export function needsPostCoreRepair(run: UpdateRunRecord): boolean {
  return (
    POST_CORE_PHASES.has(run.phase) ||
    run.steps.some(
      (step) =>
        POST_CORE_PHASES.has(step.step) ||
        step.step === "post-update verification" ||
        step.step.startsWith("finalize:"),
    )
  );
}

export function inspectNewerRecoveryHistory(
  oldestRecovery: number | undefined,
  history: UpdateRunRecord[],
) {
  if (oldestRecovery === undefined) {
    return { postCoreRuns: [], incomplete: false };
  }
  const postCoreRuns = history.filter(
    (run) =>
      run.createdAtMs >= oldestRecovery &&
      run.status === "failed" &&
      !isAcknowledgedAbandonedUpdateRun(run) &&
      needsPostCoreRepair(run),
  );
  const incomplete = history.length === 100 && (history.at(-1)?.createdAtMs ?? 0) >= oldestRecovery;
  return { postCoreRuns, incomplete };
}
