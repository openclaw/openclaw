import type { ActiveEmbeddedRunOwner } from "../../agents/embedded-agent-runner/runs.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import {
  captureSessionControllerStop,
  stopSession,
  type SessionStopHookContext,
  type SessionStopRequest,
} from "../../sessions/session-controller.stop.js";
import { abortControlledSubagents } from "./chat-abort-descendants.js";
import { createSessionAbortPersistence } from "./session-abort-persistence.js";
import { emitSessionsChanged } from "./session-change-event.js";
import { resolveSessionKeyAgentId } from "./sessions-abort-target.js";
import type { GatewayRequestContext } from "./types.js";

/** An owner from the process-wide index is not proof of this chat's physical target. */
export function matchEmbeddedChatAbortTarget(params: {
  run: ActiveEmbeddedRunOwner | undefined;
  runId: string;
  agentId: string;
  sessionKeys: readonly string[];
  sessionId: string | undefined;
  cfg: OpenClawConfig;
}) {
  const { run } = params;
  if (
    !run ||
    run.runId !== params.runId ||
    !run.sessionKey ||
    !params.sessionKeys.includes(run.sessionKey) ||
    (params.sessionId !== undefined && run.sessionId !== params.sessionId)
  ) {
    return undefined;
  }
  const agentId = run.agentId ?? resolveSessionKeyAgentId(run.sessionKey, params.cfg);
  return agentId !== undefined && normalizeAgentId(agentId) === normalizeAgentId(params.agentId)
    ? { run, agentId }
    : undefined;
}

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

/** Stop and publish an exact chat-owned embedded run after the caller authorizes its target. */
export async function stopEmbeddedChatRun(params: {
  context: GatewayRequestContext;
  embeddedRun: ActiveEmbeddedRunOwner;
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId: string;
  sessionEntry: SessionStopHookContext["sessionEntry"];
  assertCurrent: () => void;
  hookContext: SessionStopHookContext;
  afterParent: () => void;
  onAborted?: (runId: string) => void;
}) {
  const { context, embeddedRun, cfg, sessionKey, agentId, sessionEntry } = params;
  const lifecycleRevision = sessionEntry?.lifecycleRevision;
  const result = await stopEmbeddedSessionRun({
    embeddedRun,
    cfg,
    fallbackSessionKey: sessionKey,
    agentId,
    lifecycleRevision,
    assertCurrent: params.assertCurrent,
    hookContext: { ...params.hookContext, sessionEntry, sessionId: embeddedRun.sessionId },
    afterParent: params.afterParent,
    persist: createSessionAbortPersistence({
      sessionKey,
      agentId,
      lifecycleRevision,
      lifecycleGeneration: getAgentEventLifecycleGeneration(),
      startedAt: sessionEntry?.startedAt,
    }),
  });
  if (result.aborted) {
    params.onAborted?.(embeddedRun.runId);
    emitSessionsChanged(context, { sessionKey, agentId, reason: "abort" });
  }
  return result;
}
