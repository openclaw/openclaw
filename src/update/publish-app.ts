import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { summarizeGatewayServiceLayout } from "../daemon/service-layout.js";
import { resolveGatewayService } from "../daemon/service.js";
import { appLauncherNeedsRepair } from "../infra/git-release-paths.js";
import { readInstallOwner } from "../infra/install-owner.js";
import { compareSemverStrings } from "../infra/npm-registry-spec.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import { readPackageVersion } from "../infra/package-json.js";
import { readPackageReleaseSlotSync } from "../infra/package-release-slot-path.js";
import { readBuiltGatewayBuildId } from "../infra/update-git-runtime.js";
import { VERSION } from "../version.js";
import { attachLauncher } from "./attach-launcher.js";
import { writeLauncher } from "./launcher.js";
import { runCheckRelease } from "./release-commands.js";
import { PREPARE_DEADLINE_MS } from "./run.js";
import * as store from "./store.js";

export async function publishAppRelease(
  env: NodeJS.ProcessEnv = process.env,
  serviceRuntime?: string,
) {
  const root = await resolveOpenClawPackageRoot({ moduleUrl: import.meta.url });
  const owner = (await readInstallOwner(root))?.owner;
  const buildId = root ? await readBuiltGatewayBuildId(root) : null;
  const prefix = store.resolvePrefix(env);
  if (!root || !buildId || (owner !== "macos-app" && owner !== "desktop-app")) {
    throw new Error("Only a release seeded by its desktop app can replace its Gateway's release.");
  }
  const runId = randomUUID();
  const lock = await store.acquireUpdateLock(
    { runId, deadlineMs: resolveTimeoutMs("update.prepare-deadline", PREPARE_DEADLINE_MS) },
    prefix,
  );
  if (!lock.acquired) {
    throw new Error(`Update ${lock.lock.runId} is already running.`);
  }
  try {
    let release = path.join(prefix, "releases", buildId, "openclaw");
    const target = path.relative(prefix, release);
    const trial = await store.readTrial(prefix);
    const slot = path.join(prefix, "openclaw");
    if (trial?.target === target) {
      const active = ["pending", "trial", "restoring"].includes(trial.phase);
      const committed = owner === "macos-app" && trial.phase === "committed";
      if (active || (committed && readPackageReleaseSlotSync(slot)?.releaseId === buildId)) {
        if (owner === "macos-app" && (await appLauncherNeedsRepair(prefix))) {
          await writeLauncher(prefix);
        }
        return trial;
      }
    }
    if (trial?.phase === "trial" || trial?.phase === "restoring") {
      throw new Error(`Update ${trial.runId} is already running.`);
    }
    const runningRoot =
      (await fs.realpath(slot).catch(() => null)) ??
      (await summarizeGatewayServiceLayout(await resolveGatewayService().readCommand(env)))
        ?.packageRootReal;
    if (!runningRoot) {
      throw new Error("The serving Gateway release could not be found.");
    }
    if ((compareSemverStrings(await readPackageVersion(runningRoot), VERSION) ?? 0) > 0) {
      return { phase: "kept" } as const;
    }
    if (!(await fs.stat(release).catch(() => null))) {
      const staging = await store.allocateStaging({ id: buildId }, prefix);
      const mode = fsConstants.COPYFILE_FICLONE;
      await fs.cp(root, staging.releaseRoot, { recursive: true, mode, verbatimSymlinks: true });
      release = await store.publishStaging(staging);
    }
    const verdict = await runCheckRelease(
      release,
      process.execPath,
      env,
      resolveTimeoutMs("update.prepare-deadline", PREPARE_DEADLINE_MS),
    );
    if (!verdict.ok) {
      throw new Error(`The new version failed its checks: ${verdict.reason ?? verdict.detail}`);
    }
    const { previous } = await attachLauncher({ prefix, runningRoot, serviceRuntime, env });
    const pending = { runId, target, previous, buildId, version: VERSION };
    return await store.createTrialPending(pending, prefix);
  } finally {
    await lock.release();
  }
}
