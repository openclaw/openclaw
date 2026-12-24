import fs from "node:fs";
import path from "node:path";
import {
  readPackageReleaseSlotSync,
  resolvePackageReleaseSlotForRootSync,
} from "./package-release-slot-path.js";

export function resolveUpdateInstallRoot(root: string): string {
  const absolute = path.resolve(root);
  const releaseSlot =
    readPackageReleaseSlotSync(absolute)?.slot ?? resolvePackageReleaseSlotForRootSync(absolute);
  if (releaseSlot) {
    return releaseSlot;
  }
  try {
    return fs.realpathSync.native(absolute);
  } catch {
    try {
      if (!fs.lstatSync(absolute, { throwIfNoEntry: false })) {
        return path.join(fs.realpathSync.native(path.dirname(absolute)), path.basename(absolute));
      }
    } catch {}
    return absolute;
  }
}

export function updateInstallRootsMatch(left: string, right: string): boolean {
  const [a, b] = [resolveUpdateInstallRoot(left), resolveUpdateInstallRoot(right)];
  return (
    a === b ||
    resolvePackageReleaseSlotForRootSync(a) === b ||
    resolvePackageReleaseSlotForRootSync(b) === a
  );
}
