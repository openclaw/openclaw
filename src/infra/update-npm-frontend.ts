import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { releaseLauncherMarkers } from "../../release-launcher-forward.mjs";
import { normalizeProfileName, resolveProfileStateDir } from "../cli/profile-utils.js";
import { resolveBunGlobalInstallOwner } from "./detect-package-manager.js";
import { ignoreMissingPath } from "./errno.js";
import {
  GIT_RELEASE_DIR,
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

/** After an older release updated a named profile, gives the shared marker it wrote to the profile. */
export async function keepSharedForwarding(root: string, launcher: string) {
  const [shared] = resolveForwardingMarkers(root, {});
  const [own] = resolveForwardingMarkers(root, process.env);
  const read = () => fs.readFile(shared, "utf8").catch(ignoreMissingPath);
  const before = await read();
  return async <T>(result: T) => {
    const written = await read();
    if (own !== shared && written !== before && written?.trim() === launcher) {
      await fs.writeFile(own, written);
      await (before === undefined ? fs.rm(shared) : fs.writeFile(shared, before));
    }
    return result;
  };
}

/** Whether a file with the name of a marker names the launcher of a profile's state directory. */
export async function isForwardingMarker(file: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const launcher = ((await fs.readFile(file, "utf8").catch(ignoreMissingPath)) ?? "").trim();
  const name = normalizeProfileName(/launcher\.([\w-]+)$/.exec(file)?.[1]) ?? "default";
  const prefixes = [
    resolveGitReleasePrefix(env),
    path.join(resolveProfileStateDir(name, env, os.homedir), GIT_RELEASE_DIR),
  ];
  return (
    path.isAbsolute(launcher) &&
    path.basename(launcher) === GIT_RELEASE_LAUNCHER &&
    (prefixes.includes(path.dirname(launcher)) ||
      /^\/\/ OpenClaw (?:release )?launcher/m.test(
        (await fs.readFile(launcher, "utf8").catch(ignoreMissingPath)) ?? "",
      ))
  );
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
