import { recordSessionGoalChanged } from "../../sessions/session-state-events.js";
import { emitSessionsChanged } from "./session-change-event.js";
import type { GatewayRequestContext } from "./types.js";

export async function publishCommittedSessionGoalChange(
  context: GatewayRequestContext,
  change: Parameters<typeof recordSessionGoalChanged>[0],
): Promise<void> {
  try {
    const goalChanged = recordSessionGoalChanged(change);
    try {
      emitSessionsChanged(context, {
        sessionKey: change.sessionKey,
        agentId: change.agentId,
        reason: "goal",
      });
    } finally {
      await goalChanged;
    }
  } catch (error) {
    try {
      context.logGateway.warn(`Committed Goal notification failed: ${String(error)}`);
    } catch {}
  }
}
