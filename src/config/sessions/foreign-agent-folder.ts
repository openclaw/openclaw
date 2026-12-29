import path from "node:path";
import { resolveEffectiveAgentDir } from "../../agents/agent-scope-config.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { agentEngineInput } from "../../state/openclaw-agent-db-engine.js";
import { inspectFreshAgentDatabaseOwner } from "../../state/openclaw-agent-db-owner-read.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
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
