import type { ActiveEmbeddedRunOwner } from "../../agents/embedded-agent-runner/runs.js";
import { abortControlledSubagents } from "../../agents/subagents/cancel-descendants.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  captureSessionControllerStop,
  stopSession,
  type SessionStopRequest,
} from "../../sessions/session-controller.stop.js";

/**
 * Stops a run that holds a session's execution through its session-controller attachment,
 * however it started (chat, restart resume, cron, goal continuation, HTTP). Exact `chat.abort`
 * and `sessions.abort` both select such a run by its own run id and stop it here.
 */
export async function stopEmbeddedSessionRun(params: {
  embeddedRun: ActiveEmbeddedRunOwner;
  cfg: OpenClawConfig;
  fallbackSessionKey: string;
  agentId: string;
  lifecycleRevision?: string;
  assertCurrent: () => void;
  hookContext: SessionStopRequest["hookContext"];
  afterParent?: () => void;
  /** Records the cancellation before the caller responds (aborted runs only). */
  persist: (owner: ActiveEmbeddedRunOwner) => Promise<void>;
}): Promise<{
  aborted: boolean;
  descendants: Awaited<ReturnType<typeof abortControlledSubagents>> | undefined;
}> {
  const { embeddedRun, assertCurrent } = params;
  let parentStatus: ReturnType<ActiveEmbeddedRunOwner["stop"]> = "unchanged";
  let descendants: Awaited<ReturnType<typeof abortControlledSubagents>> | undefined;
  const { aborted } = await stopSession({
    source: "client-run",
    capture: captureSessionControllerStop({}),
    assertCurrent,
    reason: "rpc",
    hookContext: params.hookContext,
    afterParent: params.afterParent,
    externalParent: {
      stop: () => {
        assertCurrent();
        parentStatus = embeddedRun.stop();
        return parentStatus;
      },
      settled: embeddedRun.waitForSettlement(),
    },
    stopChildren: async (applyParentStop) => {
      descendants = await abortControlledSubagents({
        cfg: params.cfg,
        sessionKey: embeddedRun.sessionKey ?? params.fallbackSessionKey,
        agentId: params.agentId,
        requesterTurnRunId: embeddedRun.runId,
        sessionId: embeddedRun.sessionId,
        lifecycleRevision: params.lifecycleRevision,
        assertCurrent,
        beforeKill: applyParentStop,
        stopSource: "client-run",
      });
      return {
        stopped: descendants?.killed ?? 0,
        failed: descendants?.status === "error" ? descendants.failed : 0,
      };
    },
    continueChildStop: () => parentStatus === "aborted",
  }).completed;
  if (aborted) {
    await params.persist(embeddedRun);
  }
  return { aborted, descendants };
}
