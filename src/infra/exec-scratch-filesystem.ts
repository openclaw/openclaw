import path from "node:path";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { root as openRoot } from "@openclaw/fs-safe/root";
import { hasErrnoCode } from "./errno.js";
import { resolvePreferredOpenClawTmpDir } from "./tmp-openclaw-dir.js";

export async function prepareExecScratchDirectory(
  workspaceDir: string,
  options: { preferredDir: string; stateDir: string; allowMissingWorkspace?: boolean },
): Promise<string> {
  const { allowMissingWorkspace, ...fallback } = options;
  let root: Awaited<ReturnType<typeof openRoot>>;
  try {
    root = await openRoot(workspaceDir, { symlinks: "reject" });
  } catch (error) {
    if (allowMissingWorkspace && error instanceof FsSafeError && error.code === "not-found") {
      return resolvePreferredOpenClawTmpDir(fallback);
    }
    throw error;
  }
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
