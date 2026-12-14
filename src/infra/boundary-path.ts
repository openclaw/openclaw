import path from "node:path";
import { resolvePathViaExistingAncestorSync as resolvePathViaExistingAncestorSyncRaw } from "@openclaw/fs-safe/advanced";
import { safeRealpathSync } from "@openclaw/fs-safe/path";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
export { safeRealpathSync } from "@openclaw/fs-safe/path";

export function resolvePathViaExistingAncestorSync(targetPath: string): string {
  return runInDetachedAsyncContext(() => resolvePathViaExistingAncestorSyncRaw(targetPath));
}

export function resolveRealpathOrAbsolute(value: string): string {
  return safeRealpathSync(value) ?? path.resolve(value);
}

export { resolveRootPath, resolveRootPathSync } from "@openclaw/fs-safe/advanced";
