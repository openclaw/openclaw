import { getGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export function canAnchorRequesterWaitTyping(entry: SubagentRunRecord): boolean {
  return Boolean(
    entry.requesterOrigin?.channel &&
    entry.requesterOrigin.to &&
    entry.requesterAgentId &&
    entry.requesterStorePath &&
    getGatewayContextResolver(entry)?.()?.lifecycleRuntime?.startTyping,
  );
}
