import { createAbortError } from "../../infra/abort-signal.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import { isAgentDatabaseClosing } from "../../state/openclaw-agent-db-resources.js";
import {
  resolveOpenClawAgentSqlitePath,
  type OpenClawAgentDatabaseOptions,
} from "../../state/openclaw-agent-db.js";
import {
  captureOpenClawAgentDatabaseExecutionAsync,
  supportsOpenClawAgentDatabaseExecution,
} from "../../state/openclaw-agent-execution.js";
import { sessionTranscriptIndexNeedsReconcile } from "./session-transcript-index.js";
import { sessionStoreLane } from "./session-transcript-worker-resources.js";
import { withSessionHistoryWorkerDatabase } from "./session-transcript-worker-runtime.js";

export type SessionTranscriptReconcileParams = OpenClawAgentDatabaseOptions & {
  preferredSessionId?: string;
  assertCurrent?: () => void;
  signal?: AbortSignal;
};

export type PreparedReconcileParams = SessionTranscriptReconcileParams & {
  env: NodeJS.ProcessEnv;
};
export function prepareReconcileParams(
  params: SessionTranscriptReconcileParams,
): PreparedReconcileParams {
  const path = resolveOpenClawAgentSqlitePath(params);
  return {
    ...params,
    path,
    env: { ...(params.env ?? process.env) },
  };
}

export async function readSessionTranscriptProjectionStatus(
  databaseOptions: PreparedReconcileParams,
  sessionId: string,
  abortSignal?: AbortSignal,
): Promise<boolean> {
  if (supportsOpenClawAgentDatabaseExecution(databaseOptions)) {
    const closing = isAgentDatabaseClosing({
      agentId: databaseOptions.agentId,
      path: resolveOpenClawAgentSqlitePath(databaseOptions),
    });
    if (closing) {
      if (abortSignal?.aborted) {
        throw createAbortError("Operation aborted", { cause: abortSignal.reason });
      }
      return false;
    }
    const execution = await captureOpenClawAgentDatabaseExecutionAsync(databaseOptions);
    try {
      execution.assertCurrent();
      return await withSessionHistoryWorkerDatabase(
        databaseOptions,
        (owner) => owner.readProjectionStatus({ env: databaseOptions.env, sessionId }, abortSignal),
        sessionStoreLane,
      );
    } finally {
      await execution.release();
    }
  }
  const pending = withOpenClawAgentDatabaseReadOnly(
    ({ db }) => sessionTranscriptIndexNeedsReconcile(db, sessionId),
    databaseOptions,
  );
  return pending.found && pending.value;
}
