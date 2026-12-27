import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveStateDir } from "../config/paths.js";
import { isMissingPathError } from "./errno.js";
import {
  packageReleaseGlobalRoot,
  packageReleasePrefixOfRoot,
  readPackageReleaseSlotSync,
} from "./package-release-slot-path.js";
import {
  runtimeProcessExternalPackageEntrypoints,
  runtimeProcessGatewayEntrypointNames,
} from "./runtime-process-manifest.js";

const GIT_RELEASE_DIR = "git-install";

export const GIT_RELEASE_LAUNCHER = "openclaw-launcher.mjs";
export const GIT_RELEASE_TRIAL = ".trial";

export function appLauncherNeedsRepair(prefix: string): Promise<boolean> {
  const launcher = path.join(prefix, GIT_RELEASE_LAUNCHER);
  return fs.promises
    .lstat(launcher)
    .then(
      (file) =>
        file.isFile() &&
        file.size === 0 &&
        file.nlink === 1 &&
        (!process.getuid || file.uid === process.getuid()),
      isMissingPathError,
    );
}

export function gitReleaseForwardingEntry(launcher: string): string {
  return `#!/usr/bin/env node\n// Starts the OpenClaw Git release that ${launcher} selects.\nawait import(${JSON.stringify(pathToFileURL(launcher).href)});\n`;
}

export function isGitReleaseForwardingPackage(root: string, prefix: string): boolean {
  try {
    return (
      fs.readFileSync(path.join(root, "openclaw.mjs"), "utf8") ===
      gitReleaseForwardingEntry(path.join(prefix, GIT_RELEASE_LAUNCHER))
    );
  } catch {
    return false;
  }
}

export function prepareGitReleaseLayout(): string | undefined {
  const slot = gitReleaseSlot(resolveGitReleasePrefix());
  const entry = fs.lstatSync(slot, { throwIfNoEntry: false });
  if (
    !entry ||
    readPackageReleaseSlotSync(slot) ||
    (entry.isSymbolicLink() && isGitReleaseForwardingPackage(slot, path.dirname(slot)))
  ) {
    return undefined;
  }
  if (fs.existsSync(path.join(slot, ".git"))) {
    return `${slot} is a Git checkout at the release link path, so Git releases cannot be published there; move the checkout (or reinstall with another --git-dir), then update again.`;
  }
  const aside = `${slot}.displaced-${Date.now()}`;
  try {
    fs.renameSync(slot, aside);
  } catch (error) {
    return `${slot} is not a release link and could not be moved aside (${String(error)}); remove it, then update again.`;
  }
  return `${slot} was not a release link; it was moved to ${aside}.`;
}

export function resolveGitReleasePrefix(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveStateDir(env), GIT_RELEASE_DIR);
}

export function activeGitReleaseLauncherPrefix(): string | undefined {
  const launcher: unknown = Reflect.get(globalThis, Symbol.for("openclaw.gitReleaseLauncher"));
  return typeof launcher === "string" &&
    path.isAbsolute(launcher) &&
    path.basename(launcher) === GIT_RELEASE_LAUNCHER
    ? path.dirname(launcher)
    : undefined;
}

export function gitReleaseSlot(prefix: string): string {
  return path.join(prefix, "openclaw");
}

export function servingGitReleaseSlot(prefix: string, checkDeadline?: () => void): string {
  const slot = gitReleaseSlot(prefix);
  if (readPackageReleaseSlotSync(slot, checkDeadline)) {
    return slot;
  }
  checkDeadline?.();
  const legacy = path.join(packageReleaseGlobalRoot(prefix), "openclaw");
  return readPackageReleaseSlotSync(legacy, checkDeadline) ? legacy : slot;
}

export function resolveGitReleasePrefixForRoot(root: string): string | null {
  const releasePrefix = packageReleasePrefixOfRoot(root);
  if (!releasePrefix) {
    return null;
  }
  const prefix = path.dirname(path.dirname(releasePrefix));
  return path.basename(prefix) === GIT_RELEASE_DIR ? prefix : null;
}

export function resolveServingGitReleasePrefix(root: string): string | null {
  const prefix = resolveGitReleasePrefixForRoot(root);
  if (!prefix) {
    return null;
  }
  const slot = readPackageReleaseSlotSync(servingGitReleaseSlot(prefix));
  return slot?.releaseRoot === root ? slot.prefix : null;
}

/** OpenClaw.app copies its package to `<state>/runtime/<build>`; returns that state's Git release prefix. */
export function resolveAppRuntimeGitReleasePrefix(root: string): string | null {
  const build = path.resolve(root, "../../..");
  const runtimeDir = path.dirname(build);
  return path.basename(runtimeDir) === "runtime" &&
    root === path.join(packageReleaseGlobalRoot(build), "openclaw")
    ? path.join(path.dirname(runtimeDir), GIT_RELEASE_DIR)
    : null;
}

export function resolveGitReleaseLauncherForEntrypoint(entrypoint: string): string | null {
  const packagePath = path.dirname(path.dirname(path.resolve(entrypoint)));
  if (path.basename(packagePath) !== "openclaw") {
    return null;
  }
  const prefix =
    readPackageReleaseSlotSync(packagePath)?.prefix ??
    (isGitReleaseForwardingPackage(packagePath, path.dirname(packagePath))
      ? path.dirname(packagePath)
      : null);
  return prefix ? path.join(prefix, GIT_RELEASE_LAUNCHER) : null;
}

export function resolveGitReleaseEntrypointForLauncher(
  entrypoint: string,
  checkDeadline?: () => void,
): string | null {
  return path.basename(entrypoint) === GIT_RELEASE_LAUNCHER
    ? path.join(servingGitReleaseSlot(path.dirname(entrypoint), checkDeadline), "dist", "index.js")
    : null;
}

export function resolveGitReleaseEntrypointForForwardingTree(
  entrypoint: string,
  checkDeadline?: () => void,
): string | null {
  const resolved = path.resolve(entrypoint);
  const dir = path.dirname(resolved);
  const entry = path.basename(resolved);
  // A converted checkout can still be started via dist/entry as well as dist/index.
  // Resolve the same entrypoints the Gateway accepts before checking its marker.
  const tree =
    entry === runtimeProcessExternalPackageEntrypoints.cliLauncher
      ? dir
      : runtimeProcessGatewayEntrypointNames.some(
            (key) =>
              runtimeProcessExternalPackageEntrypoints[key] === `${path.basename(dir)}/${entry}`,
          )
        ? path.dirname(dir)
        : null;
  if (!tree) {
    return null;
  }
  let root: string;
  try {
    root = fs.realpathSync(tree);
  } catch {
    return null;
  }
  checkDeadline?.();
  if (!fs.existsSync(path.join(root, "release-launcher-forward.mjs"))) {
    return null;
  }
  for (const marker of [
    path.join(root, ".openclaw-launcher"),
    path.join(root, ".git", "openclaw-launcher"),
  ]) {
    checkDeadline?.();
    let launcher: string;
    try {
      launcher = fs.readFileSync(marker, "utf8").trim();
    } catch {
      continue;
    }
    checkDeadline?.();
    if (!launcher || !fs.existsSync(launcher)) {
      continue;
    }
    if (root.startsWith(path.join(path.dirname(launcher), "releases") + path.sep)) {
      return null;
    }
    checkDeadline?.();
    const release = resolveGitReleaseEntrypointForLauncher(launcher, checkDeadline);
    checkDeadline?.();
    return release && fs.existsSync(release) ? release : null;
  }
  return null;
}
