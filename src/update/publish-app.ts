import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { formatCliCommand } from "../cli/command-format.js";
import {
  resolveAppGatewayServiceRoot,
  resolveServiceEntrypointIndex,
} from "../daemon/service-layout.js";
import type { GatewayServiceCommandConfig } from "../daemon/service-types.js";
import { resolveGatewayService } from "../daemon/service.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { GIT_RELEASE_LAUNCHER } from "../infra/git-release-paths.js";
import { readInstallOwner } from "../infra/install-owner.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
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
    let release = path.join(prefix, "releases", buildId, "openclaw");
    const target = path.relative(prefix, release);
    const inFlight = await readTrial(prefix);
    if (inFlight?.phase === "trial" || inFlight?.phase === "restoring") {
      if (inFlight.target === target) {
        return inFlight;
      }
      throw new Error(`Update ${inFlight.runId} is already running.`);
    }
    const selected = await fs.realpath(path.join(prefix, "openclaw")).catch(ignoreMissingPath);
    const launcher = path.join(prefix, GIT_RELEASE_LAUNCHER);
    const rootFor = async (command: GatewayServiceCommandConfig | null) => {
      if (!command) {
        return undefined;
      }
      const entry = resolveServiceEntrypointIndex(command.programArguments);
      if (entry !== undefined && command.programArguments[entry] === launcher) {
        return selected;
      }
      const packageRoot = await resolveAppGatewayServiceRoot(command, path.dirname(prefix), owner);
      if (!packageRoot) {
        throw new Error(
          `The Gateway service belongs to another OpenClaw installation. Run ${formatCliCommand("openclaw gateway status --deep", env)} in a terminal to find its location.`,
        );
      }
      return packageRoot;
    };
    const saved = await resolveGatewayService().readCommand(env);
    const serviceRoot = await rootFor(saved);
    let serving = serviceRoot ?? selected;
    if (process.platform === "darwin") {
      const { readRunningLaunchAgentCommand } = await import("../daemon/launchd-runtime.js");
      const loaded = await readRunningLaunchAgentCommand(env, saved?.sourcePath);
      if (
        loaded &&
        (loaded.workingDirectory !== saved?.workingDirectory ||
          !isDeepStrictEqual(loaded.programArguments, saved?.programArguments))
      ) {
        serving = await rootFor(loaded);
      }
    }
    const pendingTrial = inFlight?.phase === "pending" ? inFlight : undefined;
    let recordedPrevious: string | undefined;
    if (
      pendingTrial &&
      (!serving ||
        serving ===
          (await fs.realpath(path.resolve(prefix, pendingTrial.target)).catch(ignoreMissingPath)))
    ) {
      recordedPrevious = pendingTrial.previous;
      const fallback = await fs.realpath(path.resolve(prefix, recordedPrevious));
      serving ??= fallback;
    }
    if (!serving) {
      throw new Error("The serving Gateway release could not be found.");
    }
    const pending = pendingTrial?.target === target ? pendingTrial : null;
    if (!pending) {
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
    }
    const attachment = await attachLauncher({
      prefix,
      runningRoot: serving,
      pendingTarget: pendingTrial?.target,
      serviceRoot,
      serviceRuntime,
      env,
    });
    const previous = recordedPrevious ?? attachment.previous;
    if (pending && path.resolve(prefix, pending.previous) === path.resolve(prefix, previous)) {
      return pending;
    }
    return await createTrialPending(
      pending ? { ...pending, previous } : { runId, target, previous, buildId, version: VERSION },
      prefix,
    );
  } finally {
    await lock.release();
  }
}
