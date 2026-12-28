import path from "node:path";
import { normalizeAgentId } from "../../routing/session-key.js";
import { agentEngineInput } from "../../state/openclaw-agent-db-engine.js";
import { inspectFreshAgentDatabaseOwner } from "../../state/openclaw-agent-db-owner-read.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import type { OpenClawConfig } from "../types.openclaw.js";

export async function explainMovedFolder(cfg: OpenClawConfig, env: NodeJS.ProcessEnv, db: string) {
  const source = agentEngineInput() ? undefined : await inspectFreshAgentDatabaseOwner(db);
  if (source?.status !== "owned" || cfg.session?.store) {
    return undefined;
  }
  const owner = source.agentId;
  const folder = path.resolve(db, "../..");
  if (normalizeAgentId(path.basename(folder)) === owner) {
    return undefined;
  }
  const target = path.resolve(resolveOpenClawAgentSqlitePath({ agentId: owner, env }), "../..");
  return new Error(
    `Agent folder "${folder}" holds the chat database of agent "${owner}", but OpenClaw looks for it in "${target}". OpenClaw does not start, so that nothing is lost.\nDo not move the folder away and start OpenClaw without it: worktrees and remote machines of these chats can then be removed`,
  );
}
