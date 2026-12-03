import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { summarizeGatewayServiceLayout } from "../daemon/service-layout.js";
import { resolveGatewayService } from "../daemon/service.js";
import { readInstallOwner } from "../infra/install-owner.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import { readBuiltGatewayBuildId } from "../infra/update-git-runtime.js";
import { VERSION } from "../version.js";
import { attachLauncher } from "./attach-launcher.js";
import { PREPARE_DEADLINE_MS, runCheckRelease } from "./run.js";
import {
  allocateStaging,
  createTrialPending,
  publishStaging,
  readTrial,
  resolvePrefix,
} from "./store.js";

/**
 * A desktop app seeds this package under the profile; preparation clones it into its own release
 * directory, and the release publishes itself as the pending trial without opening state. The new
 * build migrates at boot. Only the app prepares app-owned installations, so no update lock is
 * needed. The app, not the ledger, reports the outcome.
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
  // Before the first conversion the service names its release; afterwards the launcher slot does.
  const serving =
    (await fs.realpath(path.join(prefix, "openclaw")).catch(() => null)) ??
    (await summarizeGatewayServiceLayout(await resolveGatewayService().readCommand(env)))
      ?.packageRootReal;
  if (!root || !buildId || !serving || (owner !== "macos-app" && owner !== "desktop-app")) {
    throw new Error("Only a release seeded by its desktop app can replace its Gateway's release.");
  }
  // A retry reuses the identical build it already published.
  let release = path.join(prefix, "releases", buildId, "openclaw");
  if (!(await fs.stat(release).catch(() => null))) {
    const staging = await allocateStaging({ kind: "package", id: buildId }, prefix);
    const mode = fsConstants.COPYFILE_FICLONE;
    await fs.cp(root, staging.releaseRoot, { recursive: true, mode, verbatimSymlinks: true });
    release = await publishStaging(staging);
  }
  // An interrupted handoff resumes its own trial; the app restarts the service again.
  const target = path.relative(prefix, release);
  const inFlight = await readTrial(prefix);
  if (inFlight?.target === target && ["pending", "trial", "restoring"].includes(inFlight.phase)) {
    return inFlight;
  }
  const verdict = await runCheckRelease(release, process.execPath, env, PREPARE_DEADLINE_MS);
  if (!verdict.ok) {
    throw new Error(`The new version failed its checks: ${verdict.reason ?? verdict.detail}`);
  }
  const { previous } = await attachLauncher({ prefix, runningRoot: serving, serviceRuntime, env });
  const trial = { runId: randomUUID(), target, previous, buildId };
  return await createTrialPending({ ...trial, version: VERSION }, prefix);
}
