import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveSandboxConfigForAgent } from "../agents/sandbox/config.js";
import { isOwnedSessionSandboxed } from "../agents/sandbox/runtime-status.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isUnscopedSessionHostWorkspace } from "../gateway/session-workspace-roots.js";
import type { GitCheckoutLocation } from "../infra/git-read-operations.js";

type ReadManagedWorkspace =
  typeof import("../gateway/worker-environments/local-workspace-review.js").readLocalWorkspaceReviewBase;

export type SessionGitWorkspace = GitCheckoutLocation & {
  readManaged?: (
    assertCurrent: () => void,
    retainReadAuthority?: (assertOwner: () => void) => void,
  ) => ReturnType<ReadManagedWorkspace>;
};

export function resolveSessionGitWorkspace(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  entry: InternalSessionEntry;
  cwd: string;
}): SessionGitWorkspace | undefined {
  const { cfg, agentId, sessionKey, entry, cwd } = params;
  if (entry.worktree?.id) {
    const { sessionId, worktree, label, displayName, createdAt, updatedAt } = entry;
    return {
      cwd,
      workspaceRoot: cwd,
      readManaged: async (assertCurrent, retainReadAuthority) => {
        const { readLocalWorkspaceReviewBase } =
          await import("../gateway/worker-environments/local-workspace-review.js");
        return readLocalWorkspaceReviewBase({
          agentId,
          sessionKey,
          cwd,
          entry: { sessionId, worktree, label, displayName, createdAt, updatedAt },
          assertCurrent,
          retainReadAuthority,
        });
      },
    };
  }
  if (entry.execNode) {
    return { cwd, workspaceRoot: cwd };
  }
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
  if (resolveSandboxConfigForAgent(cfg, agentId).workspaceAccess === "none") {
    return undefined;
  }
  return { cwd, workspaceRoot: directory ?? workspace ?? cwd };
}
