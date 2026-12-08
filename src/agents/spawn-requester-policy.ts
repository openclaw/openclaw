import type { DelegatedToolPolicyContext } from "./delegated-tool-policy.js";
import type { RuntimeContextFragment } from "./internal-runtime-context.js";

export type SpawnWorkspacePolicy = "inherit-only" | "standard";

export function resolveSpawnWorkspacePolicy(
  source: DelegatedToolPolicyContext["inheritedToolPolicySource"],
): SpawnWorkspacePolicy {
  return source === "sender" ? "inherit-only" : "standard";
}

export function describeSpawnWorkspaceForTurn(
  policy: SpawnWorkspacePolicy,
  canSpawn: boolean,
): RuntimeContextFragment[] {
  if (!canSpawn || policy !== "inherit-only") {
    return [];
  }
  return [
    {
      kind: "runtime-instruction",
      text: "If you need a helper and sessions_spawn is available on this turn, use a hidden helper of the same agent in the inherited workspace. Omit cwd, projectId, worktree, worktreeName, and worktreeBaseRef. After a workspace refusal, retry without those fields if the task can run there.",
    },
  ];
}

/** Sender policy provenance is host-owned and survives delegated turns. */
export function resolveSenderRestrictedSpawnError(params: {
  inheritedToolPolicySource?: "sender";
  requesterAgentId?: string;
  targetAgentId?: string;
  visible?: boolean;
}): string | undefined {
  if (
    params.inheritedToolPolicySource === "sender" &&
    (params.visible || (params.targetAgentId && params.targetAgentId !== params.requesterAgentId))
  ) {
    return "This sender may only start hidden helpers of the same agent.";
  }
  return undefined;
}
