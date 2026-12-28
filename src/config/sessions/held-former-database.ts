import fs from "node:fs";
import path from "node:path";
import { normalizeAgentId } from "@openclaw/normalization-core/agent-id";
import { listAgentIds } from "../../agents/agent-roster.js";
import { isTruthyEnvValue } from "../../infra/env.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import { resolveIdentityPathViaExistingAncestorSync } from "../../infra/path-existence.js";
import { isPathInside } from "../../infra/path-guards.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import { listOpenClawRegisteredAgentDatabases } from "../../state/openclaw-agent-db-registry-listing.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../../state/openclaw-agent-db.generated.js";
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

function listNames(directory: string): string[] {
  try {
    return fs.readdirSync(directory);
  } catch {
    return [];
  }
}

function listArchivedDatabases(folderDirectory: string) {
  const archive = path.join(folderDirectory, "database-archive");
  return listNames(archive).flatMap((version) => {
    const databasePath = path.join(archive, version, "agent", "openclaw-agent.sqlite");
    return fs.existsSync(databasePath)
      ? [{ databasePath, record: path.join(archive, version, "archive.json") }]
      : [];
  });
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
    listArchivedDatabases(folderDirectory).length > 0
  );
}

export function readArchivedSessionKeys(env: NodeJS.ProcessEnv) {
  const keys = new Set<string>();
  const unreadable: string[] = [];
  const agentsDirectory = path.join(resolveStateDir(env), "agents");
  for (const folder of listNames(agentsDirectory)) {
    for (const { databasePath, record } of listArchivedDatabases(
      path.join(agentsDirectory, folder),
    )) {
      try {
        const { agentId } = JSON.parse(fs.readFileSync(record, "utf8")) as { agentId: string };
        const read = withOpenClawAgentDatabaseReadOnly(
          ({ db }) =>
            executeSqliteQuerySync(
              db,
              getNodeSqliteKysely<OpenClawAgentKyselyDatabase>(db)
                .selectFrom("session_nodes")
                .select("session_key"),
            ).rows,
          { agentId, path: databasePath, env },
        );
        if (!read.found) {
          unreadable.push(databasePath);
          continue;
        }
        for (const row of read.value) {
          keys.add(row.session_key);
        }
      } catch {
        unreadable.push(databasePath);
      }
    }
  }
  return { keys, unreadable };
}

/** Owner of a former database that stays in place because the config still uses its folder. */
export function createProtectedFormerOwnerResolver(cfg: OpenClawConfig, env: NodeJS.ProcessEnv) {
  const agentIds = new Set(listAgentIds(cfg).map((id) => normalizeAgentId(id)));
  const rows = listOpenClawRegisteredAgentDatabases({
    env,
    includeIncompatibleSchemaVersions: true,
  });
  const former = listFormerRows(agentIds, env, rows);
  const isHeld = createHeldFormerDatabaseMatcher(cfg, env, rows);
  return (databasePath: string) =>
    isHeld(databasePath)
      ? undefined
      : former.find((row) => isSameReadableDatabase(row.path, databasePath))?.agentId;
}

function listFormerRows(
  agentIds: ReadonlySet<string>,
  env: NodeJS.ProcessEnv,
  rows: readonly { agentId: string; path: string }[],
) {
  return rows.filter((row) => {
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
  const former = listFormerRows(agentIds, env, rows);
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
  if (isTruthyEnvValue(env.OPENCLAW_UPDATE_IN_PROGRESS)) {
    return createHeldFormerDatabaseMatcher(cfg, env, registered);
  }
  // Archived history never returns to ordinary imports, even after its originals are restored.
  const agentIds = new Set(listAgentIds(cfg).map((id) => normalizeAgentId(id)));
  return (databasePath: string) => isArchivedFormerDatabase(agentIds, env, databasePath);
}
