import fsSync, { type Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { ignoreMissingPath } from "../infra/errno.js";
import {
  openNodeSqliteDatabase,
  resolveImmutableSqliteFileUri,
  resolveReadOnlyShmSqliteFileUri,
} from "../infra/node-sqlite.js";
import { openSqliteReadOnlyDatabase } from "../infra/sqlite-snapshot-source.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizeAgentId } from "../routing/session-key.js";
import {
  isArtifactPreservingStateRead,
  withArtifactPreservingStateReads,
} from "../state/artifact-preserving-state-reads.js";
import { agentEngineInput } from "../state/openclaw-agent-db-engine.js";
import {
  assertSupportedAgentSchemaVersion,
  readExistingAgentSchemaMeta,
} from "../state/openclaw-agent-db-schema-read.js";

const BOOKKEEPING =
  /^(schema_meta|session_key_contract|memory_index_state|cache_entries|auth_profile_\w+|\w+_fts_(config|data))$/u;
const seen = new Set<string>();

function readFolderDatabase(pathname: string, open: () => DatabaseSync) {
  using database = open();
  assertSupportedAgentSchemaVersion(database, pathname);
  const meta = readExistingAgentSchemaMeta(database);
  const used = database
    .prepare("SELECT name FROM pragma_table_list WHERE schema = 'main'")
    .all()
    .map((table) => String(table.name))
    .filter((table) => !table.startsWith("sqlite_") && !BOOKKEEPING.test(table))
    .some((table) => database.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get());
  const owner = meta?.role === "agent" && meta.agentId ? normalizeAgentId(meta.agentId) : undefined;
  return { owner, used };
}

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
    const others = fsSync.readdirSync(folder).filter((it) => !/^(agent|\.DS_Store)$/u.test(it));
    if (
      fsSync.existsSync(path.join(folder, "agent", "codex-home", "sessions")) ||
      others.some((entry) => fsSync.readdirSync(path.join(folder, entry)).length > 0) ||
      !fsSync
        .readdirSync(path.dirname(folder))
        .some((it) => it !== path.basename(folder) && fsSync.existsSync(siblingDatabase(it)))
    ) {
      return false;
    }
    const file = fsSync.realpathSync.native(pathname);
    const readInPlace = (uri: string) =>
      readFolderDatabase(pathname, () => openNodeSqliteDatabase(uri, { readOnly: true }));
    let { owner, used } = readInPlace(resolveImmutableSqliteFileUri(file));
    if (owner === normalizeAgentId(path.basename(folder))) {
      seen.add(pathname);
      return false;
    }
    const hasContent = (suffix: string) =>
      Boolean(fsSync.statSync(file + suffix, { throwIfNoEntry: false })?.size);
    if (hasContent("-journal")) {
      return false;
    }
    if (hasContent("-wal")) {
      ({ owner, used } =
        hasContent("-shm") && (owner || !isArtifactPreservingStateRead("agent"))
          ? readInPlace(resolveReadOnlyShmSqliteFileUri(file))
          : withArtifactPreservingStateReads(
              () => readFolderDatabase(pathname, () => openSqliteReadOnlyDatabase(pathname)),
              { agentDatabases: true },
            ));
    }
    if (
      !owner ||
      owner === normalizeAgentId(path.basename(folder)) ||
      !fsSync.existsSync(siblingDatabase(owner))
    ) {
      return false;
    }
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
  selection: readonly string[] | "include-leftovers" = [],
): string[] {
  let entries: Dirent[];
  try {
    entries = fsSync.readdirSync(agentsDir, { withFileTypes: true });
  } catch (err) {
    return ignoreMissingPath(err) ?? [];
  }

  const dirs = mapAgentSessionDirs(agentsDir, entries, includeDirName);
  return selection === "include-leftovers"
    ? dirs
    : dirs.filter((sessionsDir) => !isLeftoverFolder(path.dirname(sessionsDir), selection));
}

export async function resolveAgentSessionDirs(stateDir: string): Promise<string[]> {
  const agentsDir = path.join(stateDir, "agents");
  const entries = await fs.readdir(agentsDir, { withFileTypes: true }).catch(ignoreMissingPath);
  return mapAgentSessionDirs(agentsDir, entries ?? []);
}
