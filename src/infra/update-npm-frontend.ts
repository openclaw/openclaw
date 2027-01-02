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
import { executableFileExists, realpathOrResolve } from "./path-existence.js";
import type { CommandRunner } from "./update-global-command-runner.js";
import type { GlobalInstallManager } from "./update-global-env.js";
import { listActivePnpmIsolatedGlobalPackages, resolveGlobalRoot } from "./update-global.js";
import {
  inspectNpmLauncher,
  probeNpmGlobalPrefix,
  resolveNpmGlobalPrefixLayoutFromPrefix,
} from "./update-npm-prefix.js";

export function readPackageForwardingLauncher(root: string) {
  return fs
    .readFile(path.join(root, ".openclaw-launcher"), "utf8")
    .then((marker) => (marker.trim() ? fs.realpath(path.resolve(marker.trim())) : undefined))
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
  for (const binDir of (process.env.PATH ?? "").split(path.delimiter).filter(path.isAbsolute)) {
    const layout = resolveNpmGlobalPrefixLayoutFromPrefix(
      process.platform === "win32" ? binDir : path.dirname(binDir),
    );
    const frontend = path.join(layout.globalRoot, "openclaw");
    const { launcher: command, launcherTarget } = await inspectNpmLauncher(layout);
    if (
      layout.binDir === path.resolve(binDir) &&
      launcherTarget &&
      (await executableFileExists(command)) &&
      path.dirname(launcherTarget) === (await realpathOrResolve(frontend)) &&
      (await readPackageForwardingLauncher(frontend).catch(() => undefined)) === launcher
    ) {
      return { manager: "npm", frontend };
    }
  }
  const bunFrontend = path.join(resolveBunGlobalInstallOwner().globalRoot, "openclaw");
  if ((await readPackageForwardingLauncher(bunFrontend)) === launcher) {
    return { manager: "bun", frontend: bunFrontend };
  }
  const pnpm = { manager: "pnpm", command: "pnpm" } as const;
  const globalRoot = await resolveGlobalRoot(pnpm, runCommand, timeoutMs);
  if (!globalRoot || !path.isAbsolute(globalRoot)) {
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
