import fs from "node:fs";
import path from "node:path";
import { isErrno } from "./errno.js";

export const PACKAGE_RELEASES_DIR = "releases";

const isBlockedJunction = (e: unknown) =>
  process.platform === "win32" && isErrno(e) && (e.code === "UNKNOWN" || e.errno === -4094);
function resolvePackageReleaseRootSync(root: string): string {
  for (let current = root, hop = 0; ; hop += 1) {
    try {
      return fs.realpathSync.native(current);
    } catch (error) {
      if (hop >= 8 || !isBlockedJunction(error) || !fs.lstatSync(current).isSymbolicLink()) {
        throw error;
      }
      current = path.resolve(path.dirname(current), fs.readlinkSync(current));
    }
  }
}

export const resolvePackageReleaseRoot = (root: string): Promise<string> =>
  fs.promises.realpath(root).catch((e: unknown) => {
    if (isBlockedJunction(e)) {
      return resolvePackageReleaseRootSync(root);
    }
    throw e;
  });

export type PackageReleaseSlot = {
  slot: string;
  prefix: string;
  releaseId: string;
  releasePrefix: string;
  releaseRoot: string;
  target: string;
};

export function packageReleaseGlobalRoot(prefix: string): string {
  return path.join(prefix, "lib", "node_modules");
}

function prefixOfGlobalRoot(globalRoot: string): string | null {
  const lib = path.dirname(globalRoot);
  return path.basename(globalRoot) === "node_modules" && path.basename(lib) === "lib"
    ? path.dirname(lib)
    : null;
}

export function packageReleasePrefixOfRoot(root: string): string | null {
  for (let dir = path.dirname(root); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (path.basename(path.dirname(dir)) === PACKAGE_RELEASES_DIR) {
      return dir;
    }
  }
  return null;
}

export function readPackageReleaseSlotSync(packagePath: string): PackageReleaseSlot | null {
  try {
    const absolute = path.resolve(packagePath);
    const link = fs.lstatSync(absolute);
    if (!link.isSymbolicLink()) {
      return null;
    }
    const slot = path.join(fs.realpathSync.native(path.dirname(absolute)), path.basename(absolute));
    const prefix = prefixOfGlobalRoot(path.dirname(slot)) ?? path.dirname(slot);
    const releaseRoot = resolvePackageReleaseRootSync(slot);
    const releasesDir = path.join(prefix, PACKAGE_RELEASES_DIR);
    const releaseId = path.relative(releasesDir, releaseRoot).split(path.sep)[0];
    if (
      !releaseId ||
      releaseId.startsWith(".") ||
      releaseRoot !== path.join(releasesDir, releaseId, path.relative(prefix, slot))
    ) {
      return null;
    }
    const releasePrefix = path.join(releasesDir, releaseId);
    const owner = fs.statSync(prefix).uid;
    if (
      link.uid !== owner ||
      fs.statSync(releasesDir).uid !== owner ||
      fs.statSync(releasePrefix).uid !== owner ||
      !fs.statSync(releaseRoot).isDirectory()
    ) {
      return null;
    }
    return { slot, prefix, releaseId, releasePrefix, releaseRoot, target: fs.readlinkSync(slot) };
  } catch {
    return null;
  }
}

export function resolvePackageReleaseSlotForRootSync(root: string): string | null {
  const resolved = path.resolve(root);
  const releasePrefix = packageReleasePrefixOfRoot(resolved);
  if (!releasePrefix) {
    return null;
  }
  const prefix = path.dirname(path.dirname(releasePrefix));
  const slot = readPackageReleaseSlotSync(
    path.join(prefix, path.relative(releasePrefix, resolved)),
  );
  try {
    return slot && slot.releaseRoot === fs.realpathSync.native(resolved) ? slot.slot : null;
  } catch {
    return null;
  }
}
