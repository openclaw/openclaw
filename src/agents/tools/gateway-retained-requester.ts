import type { TrustedAgentToolCaller } from "../../gateway/server-methods/types.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";

/** The requester a retained continuation re-entered, for its next agent admission. */
export function readRetainedRequesterToolCaller(): TrustedAgentToolCaller | undefined {
  const caller = getGatewayToolCallerIdentity();
  const selection = caller?.personalToolIdentityScoped ? caller.personalToolSelection : undefined;
  return caller && selection
    ? {
        agentId: caller.agentId,
        sessionKey: caller.sessionKey,
        requesterOrigin: selection.requesterOrigin,
        assertCurrent: selection.assertCurrent,
      }
    : undefined;
}
