import {
  readGitMetadataDirectories,
  readGitObjectStorageDependencies,
} from "../../infra/git-root.js";
import { getSandboxHostPathPolicyKey } from "../sandbox/host-paths.js";

export async function readWorktreeSourceStorage(root: string, assertCurrent: () => void) {
  const metadata = readGitMetadataDirectories(root, assertCurrent);
  if (!metadata) {
    return undefined;
  }
  const objects = readGitObjectStorageDependencies(metadata.commonDir, assertCurrent);
  const { readWorktreeSourceConfigDependencies } = await import("./source-config.js");
  const config = await readWorktreeSourceConfigDependencies(metadata, assertCurrent);
  return {
    ...metadata,
    dependencies: [...metadata.paths, ...objects.paths, ...config.paths],
    objectRoots: objects.roots,
    configurationComplete: config.complete,
    complete: objects.complete && config.complete,
  };
}

export function worktreeSourceAccessScope(id: string): string {
  return `worktree-source-access:${id}`;
}

export function worktreeSourcePathsOverlap(left: string, right: string): boolean {
  const a = getSandboxHostPathPolicyKey(left);
  const b = getSandboxHostPathPolicyKey(right);
  return (
    a === b ||
    a.startsWith(b.endsWith("/") ? b : `${b}/`) ||
    b.startsWith(a.endsWith("/") ? a : `${a}/`)
  );
}
