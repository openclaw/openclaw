import fsSync, { type Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { ignoreMissingPath } from "../infra/errno.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { agentEngineInput } from "../state/openclaw-agent-db-engine.js";
import { inspectOpenClawAgentDatabaseOwner } from "../state/openclaw-agent-db-owner-read.js";

const BOOKKEEPING =
  /^(schema_meta|session_key_contract|memory_index_state|cache_entries|auth_profile_\w+|\w+_fts_(config|data))$/u;
const seen = new Set<string>();

function isLeftoverFolder(agentsDir: string, name: string): boolean {
  const databaseIn = (id: string) => path.join(agentsDir, id, "agent", "openclaw-agent.sqlite");
  const pathname = databaseIn(name);
  if (agentEngineInput() || seen.has(pathname) || !fsSync.existsSync(pathname)) {
    return false;
  }
  const owner = inspectOpenClawAgentDatabaseOwner(pathname);
  if (owner.status !== "owned" || owner.agentId === normalizeAgentId(name)) {
    if (owner.status === "owned") {
      seen.add(pathname);
    }
    return false;
  }
  const folder = path.join(agentsDir, name);
  const files = fsSync.readdirSync(folder, { recursive: true, withFileTypes: true });
  if (
    !fsSync.existsSync(databaseIn(owner.agentId)) ||
    files.some((file) => file.isFile() && !/^openclaw-agent\.sqlite(-wal|-shm)?$/u.test(file.name))
  ) {
    return false;
  }
  using database = openNodeSqliteDatabase(pathname, { readOnly: true });
  const tables = database.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main'").all();
  const used = tables.some(
    ({ name: table }) =>
      !/^sqlite_/u.test(String(table)) &&
      !BOOKKEEPING.test(String(table)) &&
      database.prepare(`SELECT 1 FROM "${String(table)}" LIMIT 1`).get(),
  );
  if (!used && !seen.has(folder)) {
    seen.add(folder);
    createSubsystemLogger("agents").info(
      `Skipping folder ${folder}: it has no chats and belongs to agent "${owner.agentId}", whose chats are in ${path.join(agentsDir, owner.agentId)}.`,
    );
  }
  return !used;
}

function mapAgentSessionDirs(
  agentsDir: string,
  entries: Dirent[],
  includeDirName?: (dirName: string) => boolean,
): string[] {
  return (
    entries
      .filter(
        (entry) =>
          entry.isDirectory() &&
          (includeDirName?.(entry.name) ?? true) &&
          !isLeftoverFolder(agentsDir, entry.name),
      )
      .map((entry) => path.join(agentsDir, entry.name, "sessions"))
      // oxlint-disable-next-line unicorn/no-array-sort -- map creates a private array of session paths.
      .sort((a, b) => a.localeCompare(b))
  );
}

export function resolveAgentSessionDirsFromAgentsDirSync(
  agentsDir: string,
  includeDirName?: (dirName: string) => boolean,
): string[] {
  let entries: Dirent[];
  try {
    entries = fsSync.readdirSync(agentsDir, { withFileTypes: true });
  } catch (err) {
    return ignoreMissingPath(err) ?? [];
  }

  return mapAgentSessionDirs(agentsDir, entries, includeDirName);
}

export async function resolveAgentSessionDirs(stateDir: string): Promise<string[]> {
  const agentsDir = path.join(stateDir, "agents");
  const entries = await fs.readdir(agentsDir, { withFileTypes: true }).catch(ignoreMissingPath);
  return mapAgentSessionDirs(agentsDir, entries ?? []);
}
