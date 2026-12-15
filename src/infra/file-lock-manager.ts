import type { Root as FsSafeRoot } from "@openclaw/fs-safe/root";

export { acquireFileLockSync, createFileLockManager } from "@openclaw/fs-safe/file-lock";

export function asFsSafeFileLockRoot(root: Omit<FsSafeRoot, "walk">): FsSafeRoot {
  return root as FsSafeRoot;
}
