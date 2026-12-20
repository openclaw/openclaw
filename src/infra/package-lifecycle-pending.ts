import fs from "node:fs/promises";
import path from "node:path";
import {
  LEGACY_PACKAGE_INSTALL_GUARD_RELATIVE_PATH,
  PACKAGE_LIFECYCLE_PENDING_RELATIVE_PATH,
} from "../../scripts/lib/package-lifecycle-marker.mjs";
import { hasNodeErrorCode } from "./path-guards.js";

/** True until postinstall removes the markers, i.e. while the package is still being written. */
export async function isPackageLifecyclePending(packageRoot: string): Promise<boolean> {
  for (const marker of [
    PACKAGE_LIFECYCLE_PENDING_RELATIVE_PATH,
    LEGACY_PACKAGE_INSTALL_GUARD_RELATIVE_PATH,
  ]) {
    try {
      await fs.access(path.join(packageRoot, marker));
      return true;
    } catch (error) {
      if (!hasNodeErrorCode(error, "ENOENT")) {
        throw error;
      }
    }
  }
  return false;
}
