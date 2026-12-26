import fs from "node:fs/promises";
import path from "node:path";
import { releaseLauncherMarkers } from "../../release-launcher-forward.mjs";
import { normalizeProfileName } from "../cli/profile-utils.js";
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
import type { GlobalInstallManager } from "./update-global-env.js";
import { listActivePnpmIsolatedGlobalPackages, resolveGlobalRoot } from "./update-global.js";
import { probeNpmGlobalPrefix } from "./update-npm-prefix.js";

/** The package and Git marker of the profile in this environment; with its launcher, those it follows. */
export function resolveForwardingMarkers(
  root: string,
  env: NodeJS.ProcessEnv,
  launcher?: () => string,
) {
  const name = normalizeProfileName(env.OPENCLAW_PROFILE);
  return releaseLauncherMarkers(root, name ? { name, launcher } : null);
}

/** Whether a file with the name of a marker names an OpenClaw launcher, and no other profile's. */
export async function isForwardingMarker(file: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const launcher = ((await fs.readFile(file, "utf8").catch(ignoreMissingPath)) ?? "").trim();
  if (!path.isAbsolute(launcher) || path.basename(launcher) !== GIT_RELEASE_LAUNCHER) {
    return false;
  }
  const source = await fs.readFile(launcher, "utf8").catch(ignoreMissingPath);
  if (source !== undefined && !/^\/\/ OpenClaw (?:release )?launcher/m.test(source)) {
    return false;
  }
  const prefix = path.dirname(launcher);
  const stateDir = /^\.openclaw(?:-([\w-]+))?$/.exec(path.basename(path.dirname(prefix)));
  const own = prefix === resolveGitReleasePrefix(env);
  if (own || stateDir) {
    const owner = own ? normalizeProfileName(env.OPENCLAW_PROFILE) : stateDir?.[1];
    const name = /launcher\.([\w-]+)$/.exec(file)?.[1];
    return !name || name === owner;
  }
  return source !== undefined;
}

export function readPackageForwardingLauncher(root: string, env = process.env) {
  const launcher = () => path.join(resolveGitReleasePrefix(env), GIT_RELEASE_LAUNCHER);
  return fs
    .readFile(resolveForwardingMarkers(root, env, launcher)[0], "utf8")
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
