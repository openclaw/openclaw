import fs from "node:fs/promises";
import path from "node:path";
import { resolveStateDir } from "../../config/state-dir.js";

export async function localWorkspaceProjectionRoot(env?: NodeJS.ProcessEnv) {
  return path.join(await fs.realpath(resolveStateDir(env)), "worktree-projections");
}

export function localWorkspaceProjectionPathIn(root: string, worktreeId: string) {
  if (!/^[a-f0-9-]{36}$/u.test(worktreeId)) {
    throw new Error("Invalid managed worktree identity");
  }
  return path.join(root, worktreeId, "workspace");
}
