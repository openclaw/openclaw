/** Safety checks for deleting agents whose workspaces may overlap other agents. */
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isPathInside } from "../infra/path-guards.js";
import { normalizeAgentId, normalizeAgentIdStrict } from "../routing/session-key.js";
import { isSameOpenClawAgentDatabasePath } from "../state/openclaw-agent-db.paths.js";
import { listAgentEntries, resolveAgentWorkspaceDir } from "./agent-scope.js";
import { resolveSharedAuthStoreOwnership } from "./auth-profiles/path-resolve.js";
import type { SharedAuthStoreOwnership } from "./auth-profiles/types.js";
import { resolveLegacyInheritedAuthAgentId } from "./legacy-inherited-auth-dir.js";
import { resolveCanonicalWorkspacePath } from "./workspace-state-identity.js";

export function resolveAgentIdForDeletion(input: string): string | undefined {
  // Deletion can ignore ASCII case and surrounding whitespace, but must never derive an ID from a name.
  const id = input.trim().replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  const normalized = normalizeAgentIdStrict(id);
  return normalized.ok && normalized.value === id ? id : undefined;
}

/** True when deleting this agent database would remove the legacy shared auth store. */
export function isSharedAuthStoreOwner(params: {
  ownership: SharedAuthStoreOwnership;
  agentAuthDbPath: string;
  sharedAuthDbPath: string;
}): boolean {
  return (
    params.ownership.location === "legacy-main" &&
    isSameOpenClawAgentDatabasePath(params.agentAuthDbPath, params.sharedAuthDbPath)
  );
}

export function formatSharedAuthStoreOwnerDeleteError(agentId: string): string {
  return `Agent "${agentId}" owns the legacy shared auth store and cannot be deleted. Run openclaw doctor --fix to migrate shared auth, then retry.`;
}

export function isInheritedAuthStoreOwner(cfg: OpenClawConfig, agentId: string): boolean {
  // Relocation retires the implicit agent owner, but explicit bindings must be re-pointed.
  const explicitOwner = cfg.agents?.defaults?.authInheritance?.agentId?.trim();
  if (!explicitOwner && resolveSharedAuthStoreOwnership().location !== "legacy-main") {
    return false;
  }
  return agentId === normalizeAgentId(resolveLegacyInheritedAuthAgentId(cfg));
}
function workspacePathsOverlap(left: string, right: string): boolean {
  const normalizedLeft = resolveCanonicalWorkspacePath(left.replaceAll("\0", ""));
  const normalizedRight = resolveCanonicalWorkspacePath(right.replaceAll("\0", ""));
  return (
    isPathInside(normalizedRight, normalizedLeft) || isPathInside(normalizedLeft, normalizedRight)
  );
}

/** Lists other agents whose workspaces overlap a candidate delete target. */
export function findOverlappingWorkspaceAgentIds(
  cfg: OpenClawConfig,
  agentId: string,
  workspaceDir: string,
  env?: NodeJS.ProcessEnv,
): string[] {
  const entries = listAgentEntries(cfg);
  const normalizedAgentId = normalizeAgentId(agentId);
  const overlappingAgentIds: string[] = [];
  for (const entry of entries) {
    const otherAgentId = normalizeAgentId(entry.id);
    if (otherAgentId === normalizedAgentId) {
      continue;
    }
    const otherWorkspace = resolveAgentWorkspaceDir(cfg, otherAgentId, env);
    if (workspacePathsOverlap(workspaceDir, otherWorkspace)) {
      overlappingAgentIds.push(otherAgentId);
    }
  }
  return overlappingAgentIds;
}
