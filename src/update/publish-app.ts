import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { summarizeGatewayServiceLayout } from "../daemon/service-layout.js";
import { resolveGatewayService } from "../daemon/service.js";
import { readInstallOwner } from "../infra/install-owner.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import { readBuiltGatewayBuildId } from "../infra/update-git-runtime.js";
import { getUpdateRunAsync } from "../infra/update-run-reader.js";
import { settleTrialHistory } from "../infra/update-run-trial.js";
import {
  createUpdateRunAsync,
  finishUpdateRunAsync,
  recordUpdateRunPhaseAsync,
} from "../infra/update-run-write.async.js";
import { VERSION } from "../version.js";
import { attachLauncher } from "./attach-launcher.js";
import { PREPARE_DEADLINE_MS, runCheckRelease } from "./run.js";
import {
  acquireUpdateLock,
  allocateStaging,
  createTrialPending,
  publishStaging,
  readTrial,
  resolvePrefix,
} from "./store.js";

/**
 * The desktop app seeds a release while the old Gateway serves. Publication uses the shared
 * preparation lock and update ledger; the Gateway settles the run after the launcher trial.
 * Full runtime state migration stays at boot, after the old Gateway stops.
 */
export async function publishAppRelease(
  env: NodeJS.ProcessEnv = process.env,
  /** The app's stable service executable, which replaces an older per-build one. */
  serviceRuntime?: string,
) {
  const root = await resolveOpenClawPackageRoot({ moduleUrl: import.meta.url });
  const owner = (await readInstallOwner(root))?.owner;
  const buildId = root ? await readBuiltGatewayBuildId(root) : null;
  const prefix = resolvePrefix(env);
  if (!root || !buildId || (owner !== "macos-app" && owner !== "desktop-app")) {
    throw new Error("Only a release seeded by its desktop app can replace its Gateway's release.");
  }
  const runId = randomUUID();
  const lock = await acquireUpdateLock({ runId, deadlineMs: PREPARE_DEADLINE_MS }, prefix);
  if (!lock.acquired) {
    throw new Error(`Update ${lock.lock.runId} is already running.`);
  }
  try {
    // Before conversion the service names its release; afterwards the launcher slot does.
    const serving =
      (await fs.realpath(path.join(prefix, "openclaw")).catch(() => null)) ??
      (await summarizeGatewayServiceLayout(await resolveGatewayService().readCommand(env)))
        ?.packageRootReal;
    if (!serving) {
      throw new Error("The serving Gateway release could not be found.");
    }
    let release = path.join(prefix, "releases", buildId, "openclaw");
    const target = path.relative(prefix, release);
    const inFlight = await readTrial(prefix);
    if (inFlight && ["pending", "trial", "restoring"].includes(inFlight.phase)) {
      if (inFlight.target !== target) {
        throw new Error(`Update ${inFlight.runId} is already running.`);
      }
      // An interrupted handoff resumes its own trial, including an older app's missing row.
      await createUpdateRunAsync(
        { runId: inFlight.runId, trigger: "cli", target: { kind: "package", version: VERSION } },
        { env },
      );
      return inFlight;
    }
    await settleTrialHistory(inFlight, undefined, env);
    if (
      lock.reclaimedRunId &&
      (await getUpdateRunAsync(lock.reclaimedRunId, { env }))?.status === "running"
    ) {
      await finishUpdateRunAsync(
        lock.reclaimedRunId,
        { status: "failed", reason: "interrupted" },
        { env },
      );
    }
    await createUpdateRunAsync(
      { runId, trigger: "cli", target: { kind: "package", version: VERSION } },
      { env },
    );
    try {
      await recordUpdateRunPhaseAsync(runId, "staging", {}, { env });
      // A retry reuses the identical build it already published.
      if (!(await fs.stat(release).catch(() => null))) {
        const staging = await allocateStaging({ kind: "package", id: buildId }, prefix);
        const mode = fsConstants.COPYFILE_FICLONE;
        await fs.cp(root, staging.releaseRoot, { recursive: true, mode, verbatimSymlinks: true });
        release = await publishStaging(staging);
      }
      await recordUpdateRunPhaseAsync(runId, "validating", {}, { env });
      const verdict = await runCheckRelease(release, process.execPath, env, PREPARE_DEADLINE_MS);
      if (!verdict.ok) {
        throw new Error(`The new version failed its checks: ${verdict.reason ?? verdict.detail}`);
      }
      const { previous } = await attachLauncher({
        prefix,
        runningRoot: serving,
        serviceRuntime,
        env,
      });
      await recordUpdateRunPhaseAsync(
        runId,
        "activating",
        { after: { version: VERSION, buildId } },
        { env },
      );
      return await createTrialPending(
        { runId, target, previous, buildId, version: VERSION },
        prefix,
      );
    } catch (error) {
      // Rename can publish the trial before its directory sync throws. Keep that run pending.
      if ((await readTrial(prefix))?.runId !== runId) {
        await finishUpdateRunAsync(
          runId,
          { status: "failed", reason: error instanceof Error ? error.message : String(error) },
          { env },
        );
      }
      throw error;
    }
  } finally {
    await lock.release();
  }
}
