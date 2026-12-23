import type { DatabaseSync } from "node:sqlite";

export type ContinuationRouteBlockKey = {
  agentId: string;
  sessionKey?: string;
  turnRunId?: string;
};

/** Whether this route has adopted work or a live inventory that a contextless effect must not pass. */
export function hasContinuationRouteBlock(
  db: DatabaseSync,
  { agentId, sessionKey, turnRunId }: ContinuationRouteBlockKey,
): boolean {
  if (turnRunId) {
    const byTurn = db
      .prepare(`SELECT 1 FROM agent_delivery_adoptions WHERE execution_turn_run_id = ? LIMIT 1`)
      .get(turnRunId);
    if (byTurn) {
      return true;
    }
    const inventory = db
      .prepare(
        `SELECT 1 FROM agent_turn_effect_inventory WHERE turn_run_id = ? AND sealed = 0 LIMIT 1`,
      )
      .get(turnRunId);
    if (inventory) {
      return true;
    }
  }
  if (sessionKey) {
    const bySession = db
      .prepare(
        `SELECT 1 FROM agent_delivery_adoptions
           WHERE agent_id = ? AND session_key = ?
             AND dispatch_state IN ('not_sent', 'uncertain')
           LIMIT 1`,
      )
      .get(agentId, sessionKey);
    if (bySession) {
      return true;
    }
  }
  return false;
}
