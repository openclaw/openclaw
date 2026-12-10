import {
  resolveSessionYieldedRequesterRunId,
  resolveSessionYieldWait,
} from "../agents/subagents/registry/subagent-registry-read.js";
import { isVisibleSpawnedSession } from "../agents/subagents/spawn/subagent-capabilities.js";
import { applySessionEntryReplacements } from "../config/sessions/session-accessor.js";
import { captureSessionQueuedInputsForRestart } from "../config/sessions/session-pending-input-history.js";
import {
  createLiveRestartResumeMarker,
  restartResumeMarkerMatchesRun,
  restartResumeOwnsSession,
  restartResumeSelectionOwnsRetainedRun,
  selectRestartResumeOperatorSource,
} from "../config/sessions/session-restart-resume-scope.js";
import { restartResumeSkipReason } from "../config/sessions/session-run-lifecycle-projection.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getAgentRunContext } from "../infra/agent-run-registry.js";
import type { RestartResumeNotice } from "../infra/agent-run-registry.types.js";
import { throwIfSettledRejected } from "../infra/error-graph-internal.js";
import { findSessionControllerOperationByRunId } from "../sessions/session-controller.queries.js";
import type { createRestartResumeSummary } from "./session-restart-resume-log.js";
import {
  selectLiveRestartResumeSessions,
  type SessionIdentity,
} from "./session-restart-resume-selection.js";

/** Writes restart markers and queued-input custody for the selected live owners. */
export async function persistRunningSessions(
  params: {
    cfg: OpenClawConfig;
    signal?: AbortSignal;
    collectNotice?: (notice: RestartResumeNotice) => void;
  },
  summary: ReturnType<typeof createRestartResumeSummary>,
): Promise<void> {
  const assertCurrent = () => params.signal?.throwIfAborted();
  // Snapshot live owners before ancestry reads; persistence checks custody again before writing.
  assertCurrent();
  const sessions = await selectLiveRestartResumeSessions(params.cfg, summary);
  const selectors = new Map<string, { first: SessionIdentity; batch: SessionIdentity[] }>();
  for (const session of sessions.values()) {
    const key = JSON.stringify([session.agentId, session.storePath]);
    const group = selectors.get(key) ?? { first: session, batch: [] };
    group.batch.push(session);
    selectors.set(key, group);
  }
  // The replacement owner resolves each selector. Do not rediscover every store
  // before allowing the first marker write to commit.
  const writes = await Promise.allSettled(
    [...selectors.values()].map(async ({ first, batch }) => {
      assertCurrent();
      const selected = new Map(batch.map((session) => [session.sessionKey, session]));
      type SavedSession = {
        session: SessionIdentity;
        preserve: () => void;
        notice?: RestartResumeNotice;
      };
      const preserveQueued = await applySessionEntryReplacements<SavedSession[]>({
        agentId: first.agentId,
        storePath: first.storePath,
        sessionKeys: batch.map((session) => session.sessionKey),
        requireWriteSuccess: true,
        assertCommitAllowed: assertCurrent,
        update: async (entries) => {
          const replacements: Array<{ sessionKey: string; entry: InternalSessionEntry }> = [];
          const preserve: SavedSession[] = [];
          for (const session of batch) {
            summary.record(session.agentId, session.sessionKey, "session-missing");
          }
          for (const { sessionKey, entry } of entries) {
            assertCurrent();
            const session = selected.get(sessionKey);
            if (!session) {
              continue;
            }
            const directChat =
              session.directChat === true && isVisibleSpawnedSession(sessionKey, { entry });
            const ownerSkip = restartResumeSkipReason(sessionKey, entry, directChat);
            const skip =
              (ownerSkip === "subagent" && (session.parked || session.liveChild)
                ? undefined
                : ownerSkip) ??
              (!restartResumeOwnsSession(entry, session)
                ? "session-changed"
                : session.parked && !resolveSessionYieldWait(sessionKey, entry, session.agentId)
                  ? "session-changed"
                  : undefined);
            summary.record(session.agentId, sessionKey, skip ?? "persistence-incomplete");
            if (skip) {
              continue;
            }
            const queued = await captureSessionQueuedInputsForRestart({
              ...session,
              sessionId: entry.sessionId,
            });
            if (!session.needsResume) {
              preserve.push({ session, preserve: queued.preserve });
              summary.record(
                session.agentId,
                sessionKey,
                session.scheduledAutomation ? "automation-owned" : "reply-completed",
              );
              continue;
            }
            // Preparing a child completion can clear endedAt before its own lifecycle starts.
            // The retained lifecycle still belongs to the earlier requester in that interval.
            const retainedRequesterRunId = session.completionInput
              ? entry.lifecycleRunId
              : resolveSessionYieldedRequesterRunId(entry);
            const ownsCurrentRequester =
              restartResumeSelectionOwnsRetainedRun(session, retainedRequesterRunId) ||
              (session.interruptedOperation &&
                (!session.completionInput ||
                  (retainedRequesterRunId &&
                    findSessionControllerOperationByRunId(retainedRequesterRunId) ===
                      session.interruptedOperation)));
            const recoverRetainedRequester = retainedRequesterRunId && !ownsCurrentRequester;
            // A watched steer can yield while the child retains its original completion
            // requester. Only the root's exact saved marker may recover that later yield.
            const marker = createLiveRestartResumeMarker(entry, {
              sourceRunId: recoverRetainedRequester
                ? entry.resumeAfterRestart?.sourceRunId
                : session.sourceRunId,
              ...(directChat ? { directChat: true } : {}),
              operatorSource: recoverRetainedRequester
                ? { kind: "unavailable", reason: "no-source" }
                : session.operatorSource,
            });
            replacements.push({ sessionKey, entry: { ...entry, resumeAfterRestart: marker } });
            // The callback belongs to the uniquely selected live run, never to a stored route.
            const notice =
              params.collectNotice &&
              session.sourceRunId &&
              restartResumeMarkerMatchesRun(marker, session.sourceRunId) &&
              selectRestartResumeOperatorSource(entry, marker).kind !== "unavailable"
                ? getAgentRunContext(session.sourceRunId)?.onRestartResumeSaved
                : undefined;
            preserve.push({ session, preserve: queued.preserve, notice });
          }
          return { result: preserve, replacements };
        },
      });
      for (const { session, preserve, notice } of preserveQueued) {
        if (session.needsResume) {
          summary.record(session.agentId, session.sessionKey, "marked");
        }
        preserve();
        if (notice) {
          params.collectNotice?.(notice);
        }
      }
    }),
  );
  throwIfSettledRejected(writes, "Restart marker persistence failed");
}
