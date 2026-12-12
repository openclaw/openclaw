import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { summarizeGatewayServiceLayout } from "../daemon/service-layout.js";
import { resolveGatewayService, restoreAppGatewayLauncher } from "../daemon/service.js";
import { isMissingPathError } from "../infra/errno.js";
import { GIT_RELEASE_LAUNCHER } from "../infra/git-release-paths.js";
import { readInstallOwner } from "../infra/install-owner.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import { readPackageReleaseSlotSync } from "../infra/package-release-slot-path.js";
import { readBuiltGatewayBuildId } from "../infra/update-git-runtime.js";
import { VERSION } from "../version.js";
import { attachLauncher } from "./attach-launcher.js";
import { writeLauncher } from "./launcher.js";
import { PREPARE_DEADLINE_MS, runCheckRelease } from "./run.js";
import {
  acquireUpdateLock,
  allocateStaging,
  createTrialPending,
  publishStaging,
  readTrial,
  resolvePrefix,
} from "./store.js";

// Publication writes no update ledger: a newer build must not write schema or repair rows in a store an older Gateway has open.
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
    let release = path.join(prefix, "releases", buildId, "openclaw");
    const target = path.relative(prefix, release);
    const inFlight = await readTrial(prefix);
    const restoreLauncher = async () => {
      if (owner !== "macos-app") {
        return;
      }
      const launcher = path.join(prefix, GIT_RELEASE_LAUNCHER);
      const needsLauncher = await fs
        .lstat(launcher)
        .then((file) => file.isFile() && file.size === 0, isMissingPathError);
      if (needsLauncher) {
        await writeLauncher(prefix);
      }
      await restoreAppGatewayLauncher(env, { serviceRuntime });
    };
    const slot = path.join(prefix, "openclaw");
    if (
      inFlight?.target === target &&
      (["pending", "trial", "restoring"].includes(inFlight.phase) ||
        (owner === "macos-app" &&
          inFlight.phase === "committed" &&
          readPackageReleaseSlotSync(slot)?.releaseId === buildId))
    ) {
      await restoreLauncher();
      return inFlight;
    }
    if (inFlight?.phase === "trial" || inFlight?.phase === "restoring") {
      throw new Error(`Update ${inFlight.runId} is already running.`);
    }
    // Before conversion the service names its release; afterwards the launcher slot does.
    const serving =
      (await fs.realpath(slot).catch(() => null)) ??
      (await summarizeGatewayServiceLayout(await resolveGatewayService().readCommand(env)))
        ?.packageRootReal;
    if (!serving) {
      throw new Error("The serving Gateway release could not be found.");
    }
    // A retry reuses the identical build it already published.
    if (!(await fs.stat(release).catch(() => null))) {
      const staging = await allocateStaging({ id: buildId }, prefix);
      const mode = fsConstants.COPYFILE_FICLONE;
      await fs.cp(root, staging.releaseRoot, { recursive: true, mode, verbatimSymlinks: true });
      release = await publishStaging(staging);
    }
    const verdict = await runCheckRelease(release, process.execPath, env, PREPARE_DEADLINE_MS);
    if (!verdict.ok) {
      throw new Error(`The new version failed its checks: ${verdict.reason ?? verdict.detail}`);
    }
    await restoreLauncher();
    const { previous } = await attachLauncher({
      prefix,
      runningRoot: serving,
      serviceRuntime,
      env,
    });
    return await createTrialPending({ runId, target, previous, buildId, version: VERSION }, prefix);
  } finally {
    await lock.release();
  }
}
