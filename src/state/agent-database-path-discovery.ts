import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { hasErrnoCode } from "../infra/errno.js";
import { createOpenClawAgentDatabasePathMatcher } from "./openclaw-agent-db.paths.js";

// Directory names are hints only. Keep explicit claims, including conflicts, intact.
export function createAgentDatabaseOwnerIndex(
  targets: readonly { agentId: string; path: string }[],
): (file: string) => string | null | undefined {
  const identity = createOpenClawAgentDatabasePathMatcher().createIndex();
  const owners = new Map<string, string | null>();
  for (const { agentId, path: file } of targets) {
    const key = identity(file);
    const previous = owners.get(key);
    owners.set(key, previous === undefined || previous === agentId ? agentId : null);
  }
  return (file) => owners.get(identity(file));
}

export function createAgentDatabaseOwnerLookup(
  targets: readonly { agentId: string; path: string }[],
) {
  const ownerForPath = createAgentDatabaseOwnerIndex(targets);
  return (file: string) => {
    const owner = ownerForPath(file);
    if (owner === null) {
      throw new Error(`SQLite path aliases multiple core database owners: ${file}`);
    }
    return owner;
  };
}

export async function listDefaultAgentDatabasePaths(
  stateDir: string,
): Promise<Array<{ agentId: string; path: string }>> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(path.join(stateDir, "agents"), { withFileTypes: true });
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return [];
    }
    throw error;
  }
  return entries
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => ({
      agentId: entry.name,
      path: path.resolve(stateDir, "agents", entry.name, "agent", "openclaw-agent.sqlite"),
    }));
}
