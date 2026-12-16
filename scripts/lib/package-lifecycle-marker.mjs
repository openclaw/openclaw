import fs from "node:fs/promises";
import path from "node:path";

export const PACKAGE_LIFECYCLE_MARKER_CONTRACT_RELATIVE_PATH =
  "scripts/lib/package-lifecycle-marker.mjs";
export const PACKAGE_LIFECYCLE_PENDING_RELATIVE_PATH = ".openclaw-lifecycle-pending";
export const LEGACY_PACKAGE_INSTALL_GUARD_RELATIVE_PATH = "dist/openclaw-install-guard";

/** True until postinstall removes the markers, i.e. while the package is still being written. */
export async function isPackageLifecyclePending(packageRoot) {
  for (const marker of [
    PACKAGE_LIFECYCLE_PENDING_RELATIVE_PATH,
    LEGACY_PACKAGE_INSTALL_GUARD_RELATIVE_PATH,
  ]) {
    try {
      await fs.access(path.join(packageRoot, marker));
      return true;
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw error;
      }
    }
  }
  return false;
}
