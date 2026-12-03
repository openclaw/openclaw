import {
  resolveActiveEmbeddedRunOwnerByRunId,
  type ActiveEmbeddedRunOwner,
} from "../../agents/embedded-agent-runner/runs.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import {
  captureSessionControllerStop,
  stopSession,
  type SessionStopRequest,
} from "../../sessions/session-controller.stop.js";
import { abortControlledSubagents } from "./chat-abort-descendants.js";
import { createSessionAbortPersistence } from "./session-abort-persistence.js";
import { emitSessionsChanged } from "./session-change-event.js";
import { resolveSessionKeyAgentId } from "./sessions-abort-target.js";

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

/** Retain the exact native producer before the request loads its session row. */
export function captureExactEmbeddedStop(params: {
  runId: string;
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  rawSessionKey: string;
}) {
  const embeddedRun = resolveActiveEmbeddedRunOwnerByRunId(params.runId);
  if (
    !embeddedRun ||
    (embeddedRun.sessionKey !== params.sessionKey &&
      embeddedRun.sessionKey !== params.rawSessionKey) ||
    (embeddedRun.agentId ?? resolveSessionKeyAgentId(embeddedRun.sessionKey, params.cfg)) !==
      params.agentId
  ) {
    return undefined;
  }
  const lifecycleGeneration = getAgentEventLifecycleGeneration();
  return {
    target: embeddedRun,
    stop: async ({
      entry,
      context,
      assertCurrent,
      hookContext,
      afterParent,
    }: {
      entry: { sessionId: string; lifecycleRevision?: string; startedAt?: number } | undefined;
      context: Parameters<typeof emitSessionsChanged>[0];
      assertCurrent: () => void;
      hookContext: SessionStopRequest["hookContext"];
      afterParent: () => void;
    }) => {
      const { agentId, sessionKey } = params;
      const lifecycleRevision =
        entry?.sessionId === embeddedRun.sessionId ? entry.lifecycleRevision : undefined;
      const result = await stopEmbeddedSessionRun({
        embeddedRun,
        cfg: params.cfg,
        fallbackSessionKey: sessionKey,
        agentId,
        lifecycleRevision,
        assertCurrent,
        hookContext,
        afterParent,
        persist: createSessionAbortPersistence({
          sessionKey,
          agentId,
          lifecycleRevision,
          lifecycleGeneration,
          startedAt: entry?.startedAt,
          assertCurrent,
        }),
      });
      if (result.aborted) {
        emitSessionsChanged(context, { sessionKey, agentId, reason: "abort" });
      }
      return result;
    },
  };
}
