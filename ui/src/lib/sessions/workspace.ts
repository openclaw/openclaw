import type { GatewaySessionRow } from "../../api/types.ts";
import { t } from "../../i18n/index.ts";
import { parseAgentSessionKey } from "./session-key.ts";

export function sessionWorkspaceFileKey(
  sessionKey: string,
  root: string | undefined,
  workspacePath: string,
): string {
  return JSON.stringify(["file", sessionKey, root ?? "", workspacePath]);
}

export function isSessionWorkspaceFileSelected(
  activeId: string | null,
  sessionKey: string,
  root: string | undefined,
  path: string,
  workspacePath?: string,
): boolean {
  return (
    activeId === `file:${path}` ||
    activeId === sessionWorkspaceFileKey(sessionKey, root, workspacePath ?? path)
  );
}

function pathBasename(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, "");
  return trimmed.split(/[\\/]/).pop() || trimmed;
}

export function resolveSessionWorkspace(params: {
  session: GatewaySessionRow | undefined;
  agentWorkspace?: string;
  worktreePath?: string | null;
}): { root: string | null; label: string | null } {
  const row = params.session;
  if (!row) {
    return { root: null, label: null };
  }
  if (row.deviceFolder) {
    return { root: row.deviceFolder.path, label: pathBasename(row.deviceFolder.path) };
  }
  if (row.repositoryWorkspaceId) {
    return {
      root: row.execNode ? row.execCwd?.trim() || null : null,
      label: row.repository ? pathBasename(row.repository.url).replace(/\.git$/u, "") : null,
    };
  }
  const root = row.execNode
    ? row.execCwd?.trim() || null
    : row.spawnedWorkspaceDir?.trim() ||
      row.spawnedCwd?.trim() ||
      params.worktreePath?.trim() ||
      (!row.worktree ? params.agentWorkspace?.trim() : "") ||
      null;
  const label = row.worktree?.repoRoot
    ? pathBasename(row.worktree.repoRoot)
    : root
      ? pathBasename(root)
      : null;
  const agentId = parseAgentSessionKey(row.key)?.agentId ?? row.agentId;
  if (
    agentId &&
    root === params.agentWorkspace?.trim() &&
    (label === `workspace-${agentId}` || label === agentId)
  ) {
    return { root, label: t("sessionHovercard.workspaceLabel") };
  }
  return { root, label };
}
