import path from "node:path";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { root as openRoot } from "@openclaw/fs-safe/root";
import { hasErrnoCode } from "./errno.js";
import { resolvePreferredOpenClawTmpDir } from "./tmp-openclaw-dir.js";

/** Run in the filesystem worker because fs-safe's directory guards use sync I/O. */
export async function prepareExecScratchDirectory(
  workspaceDir: string,
  fallback: { preferredDir: string; stateDir: string },
): Promise<string> {
  const root = await openRoot(workspaceDir, { symlinks: "reject" });
  try {
    await root.mkdir(".openclaw/tmp");
  } catch (error) {
    if (error instanceof FsSafeError && error.code !== "path-alias") {
      throw error;
    }
    const cause = error instanceof FsSafeError ? error.cause : error;
    if (!hasErrnoCode(cause, "EACCES") && !hasErrnoCode(cause, "EROFS")) {
      throw error;
    }
    return resolvePreferredOpenClawTmpDir(fallback);
  }
  return path.join(root.rootReal, ".openclaw", "tmp");
}
