import fs from "node:fs/promises";
import path from "node:path";
import { resolveBunGlobalInstallOwner } from "./detect-package-manager.js";
import { ignoreMissingPath } from "./errno.js";
import {
  GIT_RELEASE_LAUNCHER,
  resolveGitReleasePrefix,
  servingGitReleaseSlot,
} from "./git-release-paths.js";
import { readPackageReleaseSlotSync } from "./package-release-slot-path.js";
import { realpathOrResolve } from "./path-existence.js";
import type { CommandRunner } from "./update-global-command-runner.js";
import { probeNpmGlobalPrefix } from "./update-npm-prefix.js";

export function readPackageForwardingLauncher(root: string) {
  return fs
    .readFile(path.join(root, ".openclaw-launcher"), "utf8")
    .then((marker) => fs.realpath(path.resolve(marker.trim())))
    .catch(ignoreMissingPath);
}

/**
 * Resolves the original global package install (npm first, then Bun) that forwards to
 * the serving managed release selected by `root`.
 *
 * Reads the serving release slot once and checks both global layouts against the
 * same forwarding launcher, so status and dry-run preview share one read-only
 * ownership lookup.
 */
export async function resolveServingPackageFrontend(
  root: string,
  timeoutMs: number,
  runCommand: CommandRunner,
): Promise<{ manager: "npm" | "bun"; frontend: string } | undefined> {
  const slot = readPackageReleaseSlotSync(servingGitReleaseSlot(resolveGitReleasePrefix()));
  if (!slot || slot.releaseRoot !== (await realpathOrResolve(root))) {
    return undefined;
  }
  const launcher = path.join(slot.prefix, GIT_RELEASE_LAUNCHER);
  const npmLayout = await probeNpmGlobalPrefix(runCommand, timeoutMs);
  if (npmLayout) {
    const npmFrontend = path.join(npmLayout.globalRoot, "openclaw");
    if ((await readPackageForwardingLauncher(npmFrontend)) === launcher) {
      return { manager: "npm", frontend: npmFrontend };
    }
  }
  const bunFrontend = path.join(resolveBunGlobalInstallOwner().globalRoot, "openclaw");
  return (await readPackageForwardingLauncher(bunFrontend)) === launcher
    ? { manager: "bun", frontend: bunFrontend }
    : undefined;
}
