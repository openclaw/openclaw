import fs from "node:fs";
import path from "node:path";
import { note } from "../../packages/terminal-core/src/note.js";
import { listAgentIds, resolveAgentDir } from "../agents/agent-scope-config.js";
import { resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { agentEngineInput } from "../state/openclaw-agent-db-engine.js";
import { inspectOpenClawAgentDatabaseOwner } from "../state/openclaw-agent-db-owner-read.js";
import { listOpenClawRegisteredAgentDatabases } from "../state/openclaw-agent-db-registry-listing.js";
import { unregisterOpenClawAgentDatabase } from "../state/openclaw-agent-db-registry.js";

function lstat(pathname: string) {
  return fs.lstatSync(pathname, { throwIfNoEntry: false });
}

function hasLegacyMainSessions(databasePath: string): boolean {
  const database = openNodeSqliteDatabase(databasePath, { readOnly: true });
  try {
    return Boolean(
      database
        .prepare("SELECT 1 FROM session_nodes WHERE session_key LIKE 'agent:main:%' LIMIT 1")
        .get(),
    );
  } catch {
    return true;
  } finally {
    database.close();
  }
}

// Moves a folder that only holds a configured agent's former database out of agents/,
// so that nothing takes its owner from the folder name.
export function parkForeignAgentFolders(cfg: OpenClawConfig, env: NodeJS.ProcessEnv): void {
  if (agentEngineInput()) {
    return;
  }
  const stateDir = resolveStateDir(env);
  const agentsRoot = path.join(stateDir, "agents");
  if (!lstat(agentsRoot)?.isDirectory()) {
    return;
  }
  const configured = listAgentIds(cfg);
  const usedDirs = [
    ...configured.map((agentId) => resolveAgentDir(cfg, agentId, env)),
    ...(cfg.session?.store ? [cfg.session.store] : []),
  ].map((used) => (fs.existsSync(used) ? fs.realpathSync(used) : path.resolve(used)));
  for (const name of fs.readdirSync(agentsRoot)) {
    const folder = path.join(agentsRoot, name);
    const databasePath = path.join(folder, "agent", "openclaw-agent.sqlite");
    if (
      configured.includes(name) ||
      !lstat(folder)?.isDirectory() ||
      !lstat(path.dirname(databasePath))?.isDirectory() ||
      !lstat(databasePath)?.isFile() ||
      // A JSON session index still has to be imported from its current place.
      fs.existsSync(path.join(folder, "sessions", "sessions.json"))
    ) {
      continue;
    }
    const realFolder = fs.realpathSync(folder);
    if (usedDirs.some((used) => used === realFolder || used.startsWith(realFolder + path.sep))) {
      continue;
    }
    const owner = inspectOpenClawAgentDatabaseOwner(databasePath);
    if (owner.status !== "owned" || owner.agentId === name || !configured.includes(owner.agentId)) {
      continue;
    }
    const registered = listOpenClawRegisteredAgentDatabases({ env }).filter(
      (entry) =>
        fs.existsSync(entry.path) && fs.realpathSync(entry.path).startsWith(realFolder + path.sep),
    );
    // Another registered owner is a conflict, and old main chats must stay visible.
    if (
      registered.some((entry) => entry.agentId !== owner.agentId) ||
      hasLegacyMainSessions(databasePath)
    ) {
      continue;
    }
    const parkedRoot = path.join(stateDir, "parked-agents");
    let destination = path.join(parkedRoot, name);
    for (let copy = 2; lstat(destination); copy += 1) {
      destination = path.join(parkedRoot, `${name}-${copy}`);
    }
    fs.mkdirSync(parkedRoot, { recursive: true, mode: 0o700 });
    fs.renameSync(folder, destination);
    for (const entry of registered) {
      unregisterOpenClawAgentDatabase({ agentId: entry.agentId, path: entry.path, env });
    }
    note(
      `- Moved ${folder} to ${destination}: its database belongs to agent "${owner.agentId}", and no configured agent uses the folder. Nothing was deleted.`,
      "Doctor changes",
    );
  }
}
