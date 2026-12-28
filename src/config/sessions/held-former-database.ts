import fs from "node:fs";
import path from "node:path";
import { normalizeAgentId } from "@openclaw/normalization-core/agent-id";
import { listAgentIds } from "../../agents/agent-roster.js";
import { isTruthyEnvValue } from "../../infra/env.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import { resolveIdentityPathViaExistingAncestorSync } from "../../infra/path-existence.js";
import { isPathInside } from "../../infra/path-guards.js";
import { listOpenClawRegisteredAgentDatabases } from "../../state/openclaw-agent-db-registry-listing.js";
import { isSameOpenClawAgentDatabasePath } from "../../state/openclaw-agent-db.paths.js";
import { resolveUserPath } from "../../utils.js";
import { resolveStateDir } from "../paths.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import type { SessionStoreRegistryRead } from "./session-sqlite-target.js";
import { resolveConfiguredAgentDatabaseCandidatePaths } from "./targets.js";

function isSameReadableDatabase(left: string, right: string) {
  try {
    return isSameOpenClawAgentDatabasePath(left, right);
  } catch {
    return false;
  }
}

function isInsideDirectory(directory: string, pathname: string) {
  if (isPathInside(directory, pathname)) {
    return true;
  }
  try {
    return isPathInside(
      resolveIdentityPathViaExistingAncestorSync(directory),
      resolveIdentityPathViaExistingAncestorSync(pathname),
    );
  } catch {
    return false;
  }
}

function isArchivedFormerDatabase(
  agentIds: ReadonlySet<string>,
  env: NodeJS.ProcessEnv,
  databasePath: string,
) {
  const agentDirectory = path.dirname(databasePath);
  const folderDirectory = path.dirname(agentDirectory);
  const directory = normalizeAgentId(path.basename(folderDirectory));
  return (
    !agentIds.has(directory) &&
    directory !== "main" &&
    path.basename(agentDirectory) === "agent" &&
    path.dirname(folderDirectory) === path.join(resolveStateDir(env), "agents") &&
    !fs.existsSync(databasePath) &&
    fs.existsSync(path.join(folderDirectory, "database-archive"))
  );
}

export function hasArchivedSessionKey(env: NodeJS.ProcessEnv, agentId: string): boolean {
  const agentsDirectory = path.join(resolveStateDir(env), "agents");
  return listNames(agentsDirectory).some((folder) => {
    const archive = path.join(agentsDirectory, folder, "database-archive");
    return listNames(archive).some((version) => {
      const databasePath = path.join(archive, version, "agent", "openclaw-agent.sqlite");
      if (!fs.existsSync(databasePath)) {
        return false;
      }
      try {
        const database = openNodeSqliteDatabase(databasePath, { readOnly: true });
        try {
          return (
            database
              .prepare("SELECT 1 FROM session_nodes WHERE session_key LIKE ? LIMIT 1")
              .get(`agent:${agentId}:%`) !== undefined
          );
        } finally {
          database.close();
        }
      } catch {
        return true;
      }
    });
  });
}

function listNames(directory: string): string[] {
  try {
    return fs.readdirSync(directory);
  } catch {
    return [];
  }
}

export function createHeldFormerDatabaseMatcher(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  registered?: SessionStoreRegistryRead,
) {
  const agentIds = new Set(listAgentIds(cfg).map((id) => normalizeAgentId(id)));
  const rows = Array.isArray(registered)
    ? registered
    : listOpenClawRegisteredAgentDatabases({ env, includeIncompatibleSchemaVersions: true });
  const former = rows.filter((row) => {
    const agentDirectory = path.dirname(row.path);
    const folderDirectory = path.dirname(agentDirectory);
    const folder = path.basename(folderDirectory);
    const directory = normalizeAgentId(folder);
    return (
      agentIds.has(row.agentId) &&
      !agentIds.has(directory) &&
      directory !== "main" &&
      path.basename(agentDirectory) === "agent" &&
      path.basename(path.dirname(folderDirectory)) === "agents" &&
      isSameReadableDatabase(
        row.path,
        path.join(resolveStateDir(env), "agents", folder, "agent", "openclaw-agent.sqlite"),
      )
    );
  });
  const isArchived = (databasePath: string) =>
    isArchivedFormerDatabase(agentIds, env, databasePath);
  if (former.length === 0) {
    return isArchived;
  }
  const configured = resolveConfiguredAgentDatabaseCandidatePaths(cfg, { env });
  const overrides = ["OPENCLAW_AGENT_DIR", "PI_CODING_AGENT_DIR"].flatMap((name) => {
    const value = env[name]?.trim();
    return value ? [resolveUserPath(value, env)] : [];
  });
  const held = former.filter(
    (row) =>
      !configured.some((pathname) => isSameReadableDatabase(pathname, row.path)) &&
      !overrides.some((directory) => isInsideDirectory(directory, row.path)),
  );
  return (databasePath: string) =>
    held.some((row) => isSameReadableDatabase(row.path, databasePath)) || isArchived(databasePath);
}

export function createUpdateHeldFormerDatabaseMatcher(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  registered?: SessionStoreRegistryRead,
) {
  return isTruthyEnvValue(env.OPENCLAW_UPDATE_IN_PROGRESS)
    ? createHeldFormerDatabaseMatcher(cfg, env, registered)
    : () => false;
}
