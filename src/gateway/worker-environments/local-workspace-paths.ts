import fs from "node:fs/promises";
import path from "node:path";
import { isNotFoundPathError } from "@openclaw/fs-safe/path";
import { resolveStateDir } from "../../config/state-dir.js";
import { ignoreMissingPath } from "../../infra/errno.js";

export async function localWorkspaceProjectionRoot(env?: NodeJS.ProcessEnv) {
  return projectionRootIn(await fs.realpath(resolveStateDir(env)));
}

function projectionRootIn(stateDir: string) {
  return path.join(stateDir, "worktree-projections");
}

const worktreeIdentity = /^[a-f0-9-]{36}$/u;

export function localWorkspaceProjectionPathIn(root: string, worktreeId: string) {
  if (!worktreeIdentity.test(worktreeId)) {
    throw new Error("Invalid managed worktree identity");
  }
  return path.join(root, worktreeId, "workspace");
}

export async function listProjectionCopies({
  stateDir,
  isTraversable,
}: {
  stateDir: string;
  isTraversable: (pathname: string) => boolean;
}) {
  try {
    const root = projectionRootIn(stateDir);
    if (!isTraversable(root) || !(await fs.lstat(root)).isDirectory()) {
      return [];
    }
    const entries = await fs.readdir(root, { withFileTypes: true });
    const candidates: { id: string; workspace: string }[] = [];
    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        !worktreeIdentity.test(entry.name) ||
        !isTraversable(path.join(root, entry.name))
      ) {
        continue;
      }
      const workspace = localWorkspaceProjectionPathIn(root, entry.name);
      if (
        isTraversable(workspace) &&
        (await fs.lstat(workspace).catch(ignoreMissingPath))?.isDirectory()
      ) {
        candidates.push({ id: entry.name, workspace });
      }
    }
    return candidates;
  } catch (error) {
    if (isNotFoundPathError(error)) {
      return [];
    }
    throw error;
  }
}
