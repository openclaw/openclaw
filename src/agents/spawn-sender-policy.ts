/**
 * Sender-restricted spawn rule, split from the spawn-requester gate so ACP target resolution can
 * use it without importing the gate back (the gate resolves ACP targets itself).
 */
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
