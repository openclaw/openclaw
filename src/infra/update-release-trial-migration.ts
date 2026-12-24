import fs from "node:fs";
import path from "node:path";
import { resolveLauncherConfig } from "../update/launcher-config.js";
import type { Trial } from "../update/store.js";
import { hasErrnoCode } from "./errno.js";
import type { GitReleaseTrial } from "./git-release-launcher.js";
import {
  gitReleaseSlot,
  resolveGitReleaseLauncherForEntrypoint,
  resolveGitReleasePrefix,
  resolveGitReleasePrefixForRoot,
} from "./git-release-paths.js";
import { JsonFileReadError, readJsonSync } from "./json-files.js";
import { resolveOpenClawPackageRootSync } from "./openclaw-root.js";
import { matchesUpdateRunId, releaseTrialPath } from "./update-run-activity.js";

function servingTrialPrefix() {
  const launcher = process.argv[1] && resolveGitReleaseLauncherForEntrypoint(process.argv[1]);
  if (launcher) {
    return path.dirname(launcher);
  }
  const root = resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url });
  return (root && resolveGitReleasePrefixForRoot(root)) ?? resolveGitReleasePrefix();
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
    const running = resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url });
    const expected = fs.realpathSync.native(path.resolve(prefix, previous));
    return (
      running !== null &&
      fs.realpathSync.native(running) === expected &&
      fs.realpathSync.native(gitReleaseSlot(prefix)) === expected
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
