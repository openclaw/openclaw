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

export function isLeftoverFolder(folder: string, configured: readonly string[]): boolean {
  const siblingDatabase = (id: string) =>
    path.join(path.dirname(folder), id, "agent", "openclaw-agent.sqlite");
  const pathname = siblingDatabase(path.basename(folder));
  try {
    if (
      agentEngineInput() ||
      configured.includes(normalizeAgentId(path.basename(folder))) ||
      seen.has(pathname) ||
      !fsSync.existsSync(pathname)
    ) {
      return false;
    }
    const inspection = inspectOpenClawAgentDatabaseOwner(pathname);
    const owner = inspection.status === "owned" ? inspection.agentId : undefined;
    const others = fsSync.readdirSync(folder).filter((it) => !/^(agent|\.DS_Store)$/u.test(it));
    if (
      !owner ||
      (owner === normalizeAgentId(path.basename(folder)) && seen.add(pathname)) ||
      !fsSync.existsSync(siblingDatabase(owner)) ||
      fsSync.existsSync(path.join(folder, "agent", "codex-home", "sessions")) ||
      others.some((entry) => fsSync.readdirSync(path.join(folder, entry)).length > 0)
    ) {
      return false;
    }
    using database = openNodeSqliteDatabase(pathname, { readOnly: true });
    const used = database
      .prepare("SELECT name FROM pragma_table_list WHERE schema = 'main'")
      .all()
      .map((table) => String(table.name))
      .filter((table) => !table.startsWith("sqlite_") && !BOOKKEEPING.test(table))
      .some((table) => database.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get());
    if (!used && !seen.has(folder)) {
      seen.add(folder);
      createSubsystemLogger("agents").info(`Skipping ${folder}: no chats of agent "${owner}".`);
    }
    return !used;
  } catch {
    return false;
  }
}

function mapAgentSessionDirs(
  agentsDir: string,
  entries: Dirent[],
  includeDirName?: (dirName: string) => boolean,
): string[] {
  return (
    entries
      .filter((entry) => entry.isDirectory() && (includeDirName?.(entry.name) ?? true))
      .map((entry) => path.join(agentsDir, entry.name, "sessions"))
      // oxlint-disable-next-line unicorn/no-array-sort -- map creates a private array of session paths.
      .sort((a, b) => a.localeCompare(b))
  );
}

export function resolveAgentSessionDirsFromAgentsDirSync(
  agentsDir: string,
  includeDirName?: (dirName: string) => boolean,
  configured: readonly string[] = [],
): string[] {
  return listAgentSessionDirPathsSync(agentsDir, includeDirName).filter(
    (sessionsDir) => !isLeftoverFolder(path.dirname(sessionsDir), configured),
  );
}

export function listAgentSessionDirPathsSync(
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
