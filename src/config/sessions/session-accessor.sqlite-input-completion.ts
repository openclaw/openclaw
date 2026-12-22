import type { AgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.types.js";
import { executeSqliteQueryTakeFirstSync } from "../../infra/kysely-sync.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { getSessionKysely, type ResolvedTranscriptScope } from "./session-accessor.sqlite-scope.js";
import { readSessionActorTransactionState } from "./session-actor-transaction.js";
import type { SessionInputCompletion } from "./session-pending-input.types.js";

export type SessionInputCompletionScope = Pick<
  ResolvedTranscriptScope,
  "sessionId" | "sessionKey"
> & {
  idempotencyKey: string;
};

export function readSessionInputCompletion(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  scope: SessionInputCompletionScope,
): SessionInputCompletion | undefined {
  const actor = readSessionActorTransactionState(database, scope);
  let row = actor?.completions.get(scope.idempotencyKey);
  if (!row && !actor?.completionsComplete) {
    row = executeSqliteQueryTakeFirstSync(
      database.db,
      getSessionKysely(database.db)
        .selectFrom("session_input_completions")
        .selectAll()
        .where("session_key", "=", scope.sessionKey)
        .where("session_id", "=", scope.sessionId)
        .where("idempotency_key", "=", scope.idempotencyKey),
    );
  }
  if (!row) {
    return undefined;
  }
  // SAFETY: only writeSessionInputCompletion writes this feature-owned table with typed terminal outcomes.
  const outcome = JSON.parse(row.outcome_json) as AgentRunTerminalOutcome;
  return { ...row, outcome };
}
