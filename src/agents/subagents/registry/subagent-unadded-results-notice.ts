import { appendSessionTranscriptReport } from "../../../config/sessions/session-accessor.js";
import { resolveSqliteScope } from "../../../config/sessions/session-accessor.sqlite-read-scope.js";
import { toDatabaseOptions } from "../../../config/sessions/session-accessor.sqlite-scope-helpers.js";
import { readSessionEntryReadOnlyInWorker } from "../../../config/sessions/session-entry-read-runtime.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../../../config/sessions/transcript-write-context-store.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { isSessionRunActive } from "../../../sessions/session-controller.queries.js";
import { waitForReplyRunEndBySessionId } from "../../../sessions/session-controller.settlement.js";
import { createKeyedPendingPromiseTracker } from "../../../shared/pending-promises.js";
import { resolveOpenClawAgentSqlitePath } from "../../../state/openclaw-agent-db.paths.js";
import { subagentRegistryLog } from "./subagent-registry-lifecycle-log.js";

const UNADDED_RESULTS_CUSTOM_TYPE = "subagent-results-not-added";
const IDLE_TIMEOUT_MS = 60_000;

const pendingNotices = createKeyedPendingPromiseTracker<void>();

const noticeKey = (sessionKey: string, agentId: string) => JSON.stringify([agentId, sessionKey]);

export async function waitForUnaddedSubagentResultsNotice(
  sessionKey: string,
  agentId: string,
): Promise<void> {
  await Promise.all(pendingNotices.pending(noticeKey(sessionKey, agentId)));
}

export async function recordUnaddedSubagentResults(
  params: Parameters<typeof appendUnaddedResultsNotice>[0],
): Promise<void> {
  if (params.count <= 0) {
    return;
  }
  await pendingNotices.track(
    noticeKey(params.requesterSessionKey, params.requesterAgentId),
    appendUnaddedResultsNotice(params),
  );
}

async function appendUnaddedResultsNotice(params: {
  requesterSessionKey: string;
  requesterAgentId: string;
  storePath?: string;
  count: number;
}): Promise<void> {
  const requester = {
    agentId: params.requesterAgentId,
    sessionKey: params.requesterSessionKey,
  };
  const scope = {
    ...requester,
    storePath:
      params.storePath?.trim() ||
      resolveOpenClawAgentSqlitePath(toDatabaseOptions(resolveSqliteScope(requester))),
  };
  const content =
    params.count === 1
      ? "This chat was stopped before a finished subagent's result was added. Open the subagent's chat to read it."
      : `This chat was stopped before ${params.count} finished subagents' results were added. Open a subagent's chat to read its result.`;
  try {
    const deadline = Date.now() + IDLE_TIMEOUT_MS;
    let stoppedSessionId: string | undefined;
    for (;;) {
      const current = await readSessionEntryReadOnlyInWorker(scope);
      stoppedSessionId ??= current?.sessionId;
      if (!current?.sessionId || current.sessionId !== stoppedSessionId) {
        return;
      }
      const remainingMs = deadline - Date.now();
      if (isSessionRunActive(current.sessionId) && remainingMs > 0) {
        await waitForReplyRunEndBySessionId(current.sessionId, remainingMs);
        continue;
      }
      const appended = await runWithoutOwnedSessionTranscriptWrites(() =>
        appendSessionTranscriptReport(
          {
            ...scope,
            sessionId: current.sessionId,
            expectedLifecycleRevision: current.lifecycleRevision,
          },
          {
            kind: "custom",
            customTypes: [UNADDED_RESULTS_CUSTOM_TYPE],
            selectReport: () => ({
              customType: UNADDED_RESULTS_CUSTOM_TYPE,
              display: true,
              content,
              details: { count: params.count },
            }),
          },
        ),
      );
      if (!appended.ok) {
        throw new Error(appended.error.code);
      }
      return;
    }
  } catch (error) {
    subagentRegistryLog.warn("could not record subagent results left out of a stopped chat", {
      count: params.count,
      error: formatErrorMessage(error),
    });
  }
}
