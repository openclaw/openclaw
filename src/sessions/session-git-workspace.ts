import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveSandboxConfigForAgent } from "../agents/sandbox/config.js";
import { isOwnedSessionSandboxed } from "../agents/sandbox/runtime-status.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isUnscopedSessionHostWorkspace } from "../gateway/session-workspace-roots.js";
import type { GitCheckoutLocation } from "../infra/git-read-operations.js";

export function resolveSessionGitWorkspace(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  entry: Partial<InternalSessionEntry>;
  cwd: string;
}): GitCheckoutLocation | undefined {
  const { cfg, agentId, sessionKey, entry, cwd } = params;
  const sandboxed = isOwnedSessionSandboxed({
    cfg,
    agentId,
    sessionKey,
    preparedSessionEntry: entry,
  });
  if (!sandboxed) {
    return isUnscopedSessionHostWorkspace(params, { root: cwd, sandboxed })
      ? { cwd }
      : { cwd, workspaceRoot: cwd };
  }
  const workspace = normalizeOptionalString(entry.spawnedWorkspaceDir);
  const directory = normalizeOptionalString(entry.spawnedCwd);
  if (entry.worktree?.id) {
    return { cwd, workspaceRoot: workspace ?? directory ?? cwd };
  }
  if (resolveSandboxConfigForAgent(cfg, agentId).workspaceAccess === "none") {
    return undefined;
  }
  return { cwd, workspaceRoot: directory ?? workspace ?? cwd };
}
