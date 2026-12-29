import fs from "node:fs";
import path from "node:path";
import { listAgentIds, listGatewayOwnedAgentIds } from "../../agents/agent-roster.js";
import { resolveEffectiveAgentDir } from "../../agents/agent-scope-config.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { escapeRegExp } from "../../shared/regexp.js";
import { readRetainedAgentDeletionIds } from "../../state/agent-deletion-journal.snapshot.worker.js";
import { agentEngineInput } from "../../state/openclaw-agent-db-engine.js";
import { readActiveOpenClawAgentDatabaseLeasesReadOnly } from "../../state/openclaw-agent-db-lease-inspection.js";
import { inspectFreshAgentDatabaseOwner } from "../../state/openclaw-agent-db-owner-read.js";
import { readAgentDatabasePreflightTargets } from "../../state/openclaw-agent-db-registry.read.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import type { OpenClawConfig } from "../types.openclaw.js";

const defaultFolder = (agentId: string, env: NodeJS.ProcessEnv) =>
  path.resolve(resolveOpenClawAgentSqlitePath({ agentId, env }), "../..");

export async function restoreMovedFolder(
  env: NodeJS.ProcessEnv,
  readConfig: () => Promise<OpenClawConfig | undefined>,
): Promise<string | undefined> {
  const statePath = resolveOpenClawStateSqlitePath(env);
  if (agentEngineInput() || !fs.existsSync(statePath)) {
    return undefined;
  }
  using state = openNodeSqliteDatabase(statePath, { readOnly: true });
  const rows = readAgentDatabasePreflightTargets(state, statePath);
  const lost = rows.filter((row) => !fs.existsSync(defaultFolder(row.agentId, env)));
  const cfg = lost.length > 0 ? await readConfig() : undefined;
  if (!cfg || cfg.session?.store) {
    return undefined;
  }
  const known = listGatewayOwnedAgentIds(cfg);
  const root = path.dirname(defaultFolder("main", env));
  const found: Array<{ agentId: string; db: string; folder: string }> = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const folder = path.join(root, entry.name);
    const db = path.join(folder, "agent", "openclaw-agent.sqlite");
    if (entry.isDirectory() && !known.includes(normalizeAgentId(entry.name)) && fs.existsSync(db)) {
      const owner = await inspectFreshAgentDatabaseOwner(db);
      if (owner.status === "owned" && lost.some((row) => row.agentId === owner.agentId)) {
        found.push({ agentId: owner.agentId, db, folder });
      }
    }
  }
  const [moved] = found;
  if (!moved || found.length > 1) {
    return undefined;
  }
  const { agentId, db, folder } = moved;
  const target = defaultFolder(agentId, env);
  const mention = `agents[\\\\/]+${escapeRegExp(path.basename(folder))}(?![\\w-])`;
  const leases = await readActiveOpenClawAgentDatabaseLeasesReadOnly({ env });
  if (
    !listAgentIds(cfg).includes(agentId) ||
    path.dirname(resolveEffectiveAgentDir(cfg, agentId, { env })) !== target ||
    new RegExp(mention, "iu").test(JSON.stringify(cfg)) ||
    readRetainedAgentDeletionIds(state).includes(agentId) ||
    leases.some((lease) => lease.agent_id === agentId) ||
    rows.some((row) => (row.agentId === agentId) !== (row.path === db) && fs.existsSync(row.path))
  ) {
    return undefined;
  }
  fs.renameSync(folder, target);
  return `Moved agent folder ${folder} back to ${target}, where the chats of agent "${agentId}" belong.`;
}

export async function explainMovedFolder(
  cfg: OpenClawConfig,
  { agentId, env, storePath: db }: { agentId: string; env: NodeJS.ProcessEnv; storePath: string },
) {
  const folder = path.resolve(db, "../..");
  if (agentEngineInput() || cfg.session?.store || folder !== defaultFolder(agentId, env)) {
    return undefined;
  }
  const source = await inspectFreshAgentDatabaseOwner(db);
  if (
    source?.status !== "owned" ||
    source.agentId === normalizeAgentId(agentId) ||
    path.dirname(db) === resolveEffectiveAgentDir(cfg, source.agentId, { env })
  ) {
    return undefined;
  }
  return new Error(
    `Agent folder "${folder}" holds the chat database of agent "${source.agentId}", but OpenClaw looks for it in "${defaultFolder(source.agentId, env)}". OpenClaw did not open it, so that nothing is lost.\nDo not move the folder away and run OpenClaw without it: worktrees and remote machines of these chats can then be removed`,
  );
}
