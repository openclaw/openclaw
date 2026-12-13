import fs from "node:fs";
import path from "node:path";

export const PACKAGE_RELEASES_DIR = "releases";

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
    const target = fs.readlinkSync(slot);
    const releaseRoot = fs.realpathSync.native(
      process.platform === "win32" ? path.resolve(path.dirname(slot), target) : slot,
    );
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
    return { slot, prefix, releaseId, releasePrefix, releaseRoot, target };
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
