import type { OpenClawAgentDatabaseOptions } from "../../state/openclaw-agent-db-contract.js";
import type { SessionForkPlan, SessionForkPlanRequest } from "./session-parent-fork.types.js";
import { withSessionHistoryWorkerDatabase } from "./session-transcript-worker-runtime.js";

/** Plans a shared fork on the read-only workers, so other chats can save meanwhile. */
export function readSessionForkPlan(
  database: OpenClawAgentDatabaseOptions & { agentId: string; path: string },
  plan: SessionForkPlanRequest,
): Promise<SessionForkPlan> {
  return withSessionHistoryWorkerDatabase(database, (owner) =>
    owner.readForkPlan({ env: database.env, plan }),
  );
}
