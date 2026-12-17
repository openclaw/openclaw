import fs from "node:fs/promises";
import path from "node:path";
import { resolveStateDir } from "../../config/state-dir.js";

export async function localWorkspaceProjectionRoot(env?: NodeJS.ProcessEnv) {
  return path.join(await fs.realpath(resolveStateDir(env)), "worktree-projections");
}

export async function assertLocalWorkspaceDirectory(directory: string) {
  const stat = await fs.lstat(directory);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (await fs.realpath(directory)) !== directory
  ) {
    throw new Error("Local sandbox workspace directory changed; preserved for recovery");
  }
}
