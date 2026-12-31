import fs from "node:fs/promises";
import path from "node:path";
import { isNotFoundPathError } from "@openclaw/fs-safe/path";
import { resolveStateDir } from "../../config/state-dir.js";

export async function localWorkspaceProjectionRoot(env?: NodeJS.ProcessEnv) {
  return path.join(await fs.realpath(resolveStateDir(env)), "worktree-projections");
}

const worktreeIdentity = /^[a-f0-9-]{36}$/u;

export function localWorkspaceProjectionPathIn(root: string, worktreeId: string) {
  if (!worktreeIdentity.test(worktreeId)) {
    throw new Error("Invalid managed worktree identity");
  }
  return path.join(root, worktreeId, "workspace");
}

export async function listLocalWorkspaceProjections(env?: NodeJS.ProcessEnv) {
  try {
    const root = await localWorkspaceProjectionRoot(env);
    const entries = await fs.readdir(root, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && worktreeIdentity.test(entry.name))
      .map(({ name: id }) => ({ id, workspace: localWorkspaceProjectionPathIn(root, id) }));
  } catch (error) {
    if (isNotFoundPathError(error)) {
      return [];
    }
    throw error;
  }
}
