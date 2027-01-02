import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { resolveSqliteDatabaseFilePaths } from "../infra/sqlite-files.js";
import type { OpenClawAgentDatabaseOptions } from "./openclaw-agent-db-contract.js";
import { resolveOpenClawAgentSqlitePath } from "./openclaw-agent-db.paths.js";

const OPENCLAW_AGENT_DB_DIR_MODE = 0o700;
const OPENCLAW_AGENT_DB_FILE_MODE = 0o600;

function ensureMode(target: string, mode: number): void {
  if (process.platform === "win32" || (statSync(target).mode & 0o7777) !== mode) {
    chmodSync(target, mode);
  }
}

function resolveAgentDatabaseModeTargets(pathname: string, options: OpenClawAgentDatabaseOptions) {
  const dir = path.dirname(pathname);
  const defaultPath = resolveOpenClawAgentSqlitePath({
    agentId: options.agentId,
    env: options.env,
  });
  return { dir, isDefaultAgentDatabase: path.resolve(pathname) === path.resolve(defaultPath) };
}

export function agentDatabasePermissionsNeedRepair(
  pathname: string,
  options: OpenClawAgentDatabaseOptions,
): boolean {
  if (process.platform === "win32") {
    return true;
  }
  const { dir, isDefaultAgentDatabase } = resolveAgentDatabaseModeTargets(pathname, options);
  if (!existsSync(dir)) {
    return true;
  }
  const differs = (target: string, mode: number) => (statSync(target).mode & 0o7777) !== mode;
  if (isDefaultAgentDatabase && differs(dir, OPENCLAW_AGENT_DB_DIR_MODE)) {
    return true;
  }
  return resolveSqliteDatabaseFilePaths(pathname).some((candidate) => {
    try {
      return differs(candidate, OPENCLAW_AGENT_DB_FILE_MODE);
    } catch (error) {
      // SAFETY: statSync throws Node system errors, which carry an errno code.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return false;
      }
      throw error;
    }
  });
}

export function ensureOpenClawAgentDatabasePermissions(
  pathname: string,
  options: OpenClawAgentDatabaseOptions,
): void {
  const { dir, isDefaultAgentDatabase } = resolveAgentDatabaseModeTargets(pathname, options);
  const dirExisted = existsSync(dir);
  mkdirSync(dir, { recursive: true, mode: OPENCLAW_AGENT_DB_DIR_MODE });
  if (isDefaultAgentDatabase || !dirExisted) {
    ensureMode(dir, OPENCLAW_AGENT_DB_DIR_MODE);
  }
  for (const candidate of resolveSqliteDatabaseFilePaths(pathname)) {
    try {
      ensureMode(candidate, OPENCLAW_AGENT_DB_FILE_MODE);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }
}
