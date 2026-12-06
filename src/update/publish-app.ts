import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { summarizeGatewayServiceLayout } from "../daemon/service-layout.js";
import { resolveGatewayService } from "../daemon/service.js";
import { readInstallOwner } from "../infra/install-owner.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import { packageReleaseLinkTarget } from "../infra/package-release-slot.js";
import { readBuiltGatewayBuildId } from "../infra/update-git-runtime.js";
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
      // An interrupted handoff resumes its own trial; the app restarts the service again.
      return inFlight;
    }
    // A retry reuses the identical build it already published.
    if (!(await fs.stat(release).catch(() => null))) {
      const staging = await allocateStaging({ kind: "package", id: buildId }, prefix);
      const mode = fsConstants.COPYFILE_FICLONE;
      await fs.cp(root, staging.releaseRoot, { recursive: true, mode, verbatimSymlinks: true });
      // Keep the seed's package lookup for imports from nested plugin packages.
      const lookup = path.join("node_modules", "openclaw");
      await fs.mkdir(path.join(staging.path, "node_modules"));
      await fs.symlink(
        packageReleaseLinkTarget(path.join(path.dirname(release), lookup), release),
        path.join(staging.path, lookup),
        "junction",
      );
      release = await publishStaging(staging);
    }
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
    return await createTrialPending({ runId, target, previous, buildId, version: VERSION }, prefix);
  } finally {
    await lock.release();
  }
}
