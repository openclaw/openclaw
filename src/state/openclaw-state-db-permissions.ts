import { existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { hasErrnoCode } from "../infra/errno.js";
import { resolveSqliteDatabaseFilePaths } from "../infra/sqlite-files.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";
import { applyBestEffortPrivateStateMode } from "./private-state-mode.js";

const OPENCLAW_STATE_DIR_MODE = 0o700;
const OPENCLAW_STATE_FILE_MODE = 0o600;

function resolveStatePermissionDirectory(pathname: string, env: NodeJS.ProcessEnv) {
  const dir = path.dirname(pathname);
  const defaultPath = resolveOpenClawStateSqlitePath(env);
  const isDefaultStateDatabase = path.resolve(pathname) === path.resolve(defaultPath);
  if (isDefaultStateDatabase && dir !== path.dirname(defaultPath)) {
    throw new Error(`OpenClaw state database path resolved outside its state dir: ${pathname}`);
  }
  return { dir, isDefaultStateDatabase };
}

export function ensureOpenClawStatePermissions(
  pathname: string,
  env: NodeJS.ProcessEnv,
  options: { createDirectory?: boolean } = {},
): void {
  const { dir, isDefaultStateDatabase } = resolveStatePermissionDirectory(pathname, env);
  const dirExisted = existsSync(dir);
  if (options.createDirectory) {
    mkdirSync(dir, { recursive: true, mode: OPENCLAW_STATE_DIR_MODE });
  }
  // Default state contains credentials-adjacent metadata; custom existing dirs keep caller modes.
  if (isDefaultStateDatabase || !dirExisted) {
    applyBestEffortPrivateStateMode(dir, OPENCLAW_STATE_DIR_MODE);
  }
  for (const candidate of resolveSqliteDatabaseFilePaths(pathname)) {
    if (existsSync(candidate)) {
      try {
        applyBestEffortPrivateStateMode(candidate, OPENCLAW_STATE_FILE_MODE);
      } catch (error) {
        // SQLite removes -wal/-shm at checkpoint or close, so a concurrent opener
        // can delete a sidecar between this check and the chmod. A vanished sidecar
        // has nothing left to harden. The main database keeps its fail-loud
        // boundary: swallowing its ENOENT would fall through to an open that
        // creates a fresh empty database instead of surfacing the loss.
        if (candidate === pathname || !hasErrnoCode(error, "ENOENT")) {
          throw error;
        }
      }
    }
  }
}

/**
 * Read-only: whether {@link ensureOpenClawStatePermissions} would chmod an existing
 * database, sidecar or (default) state directory. A filesystem that ignores chmod
 * keeps reporting drift, as the repair keeps attempting it.
 */
export function hasOpenClawStatePermissionDrift(pathname: string, env: NodeJS.ProcessEnv): boolean {
  const { dir, isDefaultStateDatabase } = resolveStatePermissionDirectory(pathname, env);
  const targets: Array<[string, number]> = resolveSqliteDatabaseFilePaths(pathname).map(
    (candidate) => [candidate, OPENCLAW_STATE_FILE_MODE],
  );
  if (isDefaultStateDatabase) {
    targets.push([dir, OPENCLAW_STATE_DIR_MODE]);
  }
  return targets.some(([target, mode]) => {
    try {
      return (statSync(target).mode & 0o7777) !== mode;
    } catch (error) {
      if (hasErrnoCode(error, "ENOENT")) {
        return false;
      }
      throw error;
    }
  });
}
