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
import {
  globalPackageManagerProbeOptions,
  type GlobalInstallManager,
} from "./update-global-env.js";
import { listActivePnpmIsolatedGlobalPackages } from "./update-global.js";
import { probeNpmGlobalPrefix, readPackageManagerProbeValue } from "./update-npm-prefix.js";

export function readPackageForwardingLauncher(root: string) {
  return fs
    .readFile(path.join(root, ".openclaw-launcher"), "utf8")
    .then((marker) => fs.realpath(path.resolve(marker.trim())))
    .catch(ignoreMissingPath);
}

// The npm, Bun or pnpm global package that forwards to the serving managed release.
export async function resolveServingPackageFrontend(
  root: string,
  timeoutMs: number,
  runCommand: CommandRunner,
): Promise<{ manager: GlobalInstallManager; frontend: string } | undefined> {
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
  if ((await readPackageForwardingLauncher(bunFrontend)) === launcher) {
    return { manager: "bun", frontend: bunFrontend };
  }
  const pnpm = await runCommand(
    ["pnpm", "root", "-g"],
    globalPackageManagerProbeOptions(timeoutMs),
  ).catch(() => null);
  const globalRoot = pnpm?.code === 0 ? readPackageManagerProbeValue(pnpm.stdout) : "";
  if (!path.isAbsolute(globalRoot)) {
    return undefined;
  }
  for (const frontend of [
    ...(await listActivePnpmIsolatedGlobalPackages({ globalRoot })).map((p) => p.packageRoot),
    path.join(globalRoot, "openclaw"),
  ]) {
    if ((await readPackageForwardingLauncher(frontend)) === launcher) {
      return { manager: "pnpm", frontend };
    }
  }
  return undefined;
}
