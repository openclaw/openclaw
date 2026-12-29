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

export async function explainMovedFolder(
  cfg: OpenClawConfig,
  { agentId, env, storePath: db }: { agentId: string; env: NodeJS.ProcessEnv; storePath: string },
) {
  const defaultFolder = (id: string) =>
    path.resolve(resolveOpenClawAgentSqlitePath({ agentId: id, env }), "../..");
  const folder = path.resolve(db, "../..");
  if (agentEngineInput() || cfg.session?.store || folder !== defaultFolder(agentId)) {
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
    `Agent folder "${folder}" holds the chat database of agent "${source.agentId}", but OpenClaw looks for it in "${defaultFolder(source.agentId)}". OpenClaw did not open it, so that nothing is lost.\nDo not move the folder away and run OpenClaw without it: worktrees and remote machines of these chats can then be removed`,
  );
}

async function moveFolderBack(env: NodeJS.ProcessEnv, log: (message: string) => void) {
  const dirOf = (agentId: string) => path.dirname(resolveOpenClawAgentSqlitePath({ agentId, env }));
  const statePath = resolveOpenClawStateSqlitePath(env);
  using state = openNodeSqliteDatabase(statePath, { readOnly: true });
  const rows = readAgentDatabasePreflightTargets(state, statePath);
  const ids = rows.map((row) => row.agentId);
  const lost = ids.filter((id) => !fs.existsSync(path.dirname(dirOf(id))));
  if (agentEngineInput() || lost.length === 0) {
    return false;
  }
  const root = path.resolve(dirOf("main"), "../..");
  const found: Array<{ agentId: string; db: string; folder: string }> = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const folder = path.join(root, entry.name);
    const db = path.join(folder, "agent", "openclaw-agent.sqlite");
    if (entry.isDirectory() && fs.existsSync(db)) {
      const owner = await inspectFreshAgentDatabaseOwner(db);
      if (owner.status === "owned" && lost.includes(owner.agentId)) {
        found.push({ agentId: owner.agentId, db, folder });
      }
    }
  }
  const [moved] = found;
  if (!moved || found.length > 1) {
    return false;
  }
  const { agentId, db, folder } = moved;
  const { createConfigIO } = await import("../io.js");
  const { config, valid } = await createConfigIO({ env, observe: false }).readConfigFileSnapshot();
  const name = path.basename(folder);
  const leases = await readActiveOpenClawAgentDatabaseLeasesReadOnly({ env });
  if (
    !valid ||
    config.session?.store ||
    !listAgentIds(config).includes(agentId) ||
    listGatewayOwnedAgentIds(config).includes(normalizeAgentId(name)) ||
    resolveEffectiveAgentDir(config, agentId, { env }) !== dirOf(agentId) ||
    new RegExp(`agents[\\\\/]+${escapeRegExp(name)}(?![\\w-])`, "iu").test(
      JSON.stringify(config),
    ) ||
    fs.readdirSync(folder).some((it) => !/^(agent|sessions|qmd|session-.+|\..+)$/u.test(it)) ||
    readRetainedAgentDeletionIds(state).includes(agentId) ||
    leases.some((lease) => lease.agent_id === agentId) ||
    rows.some((row) => (row.agentId === agentId) !== (row.path === db) && fs.existsSync(row.path))
  ) {
    return false;
  }
  const target = path.dirname(dirOf(agentId));
  fs.renameSync(folder, target);
  log(`Moved agent folder ${folder} to ${target}, where agent "${agentId}" keeps its chats.`);
  return true;
}

export const restoreMovedFolder = (env: NodeJS.ProcessEnv, log: (message: string) => void) =>
  moveFolderBack(env, log).catch(() => false);
