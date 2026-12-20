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

async function resolvePnpmForwardingFrontend(
  launcher: string,
  timeoutMs: number,
  runCommand: CommandRunner,
): Promise<string | undefined> {
  const result = await runCommand(
    ["pnpm", "root", "-g"],
    globalPackageManagerProbeOptions(timeoutMs),
  ).catch(() => null);
  const globalRoot = result?.code === 0 ? readPackageManagerProbeValue(result.stdout) : "";
  if (!globalRoot || !path.isAbsolute(globalRoot)) {
    return undefined;
  }
  const isolated = await listActivePnpmIsolatedGlobalPackages({ globalRoot });
  const candidates = [
    ...isolated.map((entry) => entry.packageRoot),
    path.join(globalRoot, "openclaw"),
  ];
  for (const candidate of candidates) {
    if ((await readPackageForwardingLauncher(candidate)) === launcher) {
      return candidate;
    }
  }
  return undefined;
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
  const pnpmFrontend = await resolvePnpmForwardingFrontend(launcher, timeoutMs, runCommand);
  return pnpmFrontend ? { manager: "pnpm", frontend: pnpmFrontend } : undefined;
}
