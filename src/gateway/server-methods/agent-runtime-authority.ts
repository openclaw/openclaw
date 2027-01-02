import { isMessageActionTurnCurrent } from "../message-action-turn-capability.js";
import type { GatewayClient } from "./types.js";

export function captureAgentRuntimeTurnAssertion(
  client: GatewayClient | null | undefined,
): (() => void) | undefined {
  const identity = client?.internal?.agentRuntimeIdentity;
  if (!identity?.messageActionContext) {
    return undefined;
  }
  return () => {
    if (!isMessageActionTurnCurrent(identity)) {
      throw new TypeError("The message turn has ended. Start a new turn to retry.");
    }
  };
}
