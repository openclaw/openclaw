import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { captureExecRequestCancellation } from "../../agents/bash-process-control.js";
import type { ActiveEmbeddedRunOwner } from "../../agents/embedded-agent-runner/runs.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import {
  canRequesterAbortChatRun,
  type ChatAbortRequester,
  type ChatAbortTarget,
} from "./chat-abort-authorization.js";
import { abortControlledSubagents, descendantAbortError } from "./chat-abort-descendants.js";
import type { ChatAbortSessionSnapshot } from "./chat-aborted-partial.js";
import { createSessionAbortPersistence } from "./session-abort-persistence.js";
import { emitSessionsChanged } from "./session-change-event.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

export async function stopEmbeddedSessionRun(params: {
  owner: ActiveEmbeddedRunOwner;
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId: string;
  lifecycleRevision?: string;
  assertCurrent: () => void;
  persist: ReturnType<typeof createSessionAbortPersistence>;
  execCancellation?: Parameters<typeof abortControlledSubagents>[0]["execCancellation"];
  hasChatController: () => boolean;
}) {
  const { owner, assertCurrent } = params;
  let aborted = false;
  const descendants = await abortControlledSubagents({
    cfg: params.cfg,
    sessionKey: owner.sessionKey ?? params.sessionKey,
    agentId: params.agentId,
    requesterTurnRunId: owner.runId,
    sessionId: owner.sessionId,
    lifecycleRevision: params.lifecycleRevision,
    execCancellation: params.execCancellation,
    assertCurrent,
    // Reserve descendants before signaling, but cancel them only after the exact parent accepts.
    beforeKill: () => {
      assertCurrent();
      return (aborted = !params.hasChatController() && owner.abort());
    },
  });
  if (aborted) {
    await params.persist(owner);
  }
  return { aborted, descendants };
}

/** Handle exact work that has no Gateway chat controller or queued chat source. */
export async function stopControllerlessChatRun(params: {
  abortCfg: OpenClawConfig;
  abortAgentId: string;
  canonicalAbortSessionKey: string;
  rawSessionKey: string;
  runId: string;
  embeddedRun: ActiveEmbeddedRunOwner | undefined;
  abortSessionEntry: Extract<ChatAbortSessionSnapshot, { ok: true }>["value"]["entry"];
  context: GatewayRequestHandlerOptions["context"];
  requester: ChatAbortRequester;
  assertCurrent: () => void;
  authorizeRunTarget: (target: ChatAbortTarget) => boolean;
  respond: GatewayRequestHandlerOptions["respond"];
  respondWithWorkerRuns: (runIds: string[]) => Promise<void>;
}): Promise<boolean> {
  const {
    abortCfg,
    abortAgentId,
    canonicalAbortSessionKey,
    rawSessionKey,
    runId,
    embeddedRun,
    abortSessionEntry,
    context,
    requester,
    assertCurrent,
    authorizeRunTarget,
    respond,
    respondWithWorkerRuns,
  } = params;
  const matchesEmbeddedRun =
    embeddedRun?.sessionKey &&
    (embeddedRun.sessionKey === rawSessionKey ||
      embeddedRun.sessionKey === canonicalAbortSessionKey) &&
    embeddedRun.sessionId === abortSessionEntry?.sessionId &&
    (!embeddedRun.agentId ||
      normalizeAgentId(embeddedRun.agentId) === normalizeAgentId(abortAgentId));
  const commands = captureExecRequestCancellation({
    runId,
    sessionKey: canonicalAbortSessionKey,
    sessionId: abortSessionEntry?.sessionId,
    agentId: abortAgentId,
  });
  if (commands.owners.length > 0) {
    for (const owner of commands.owners) {
      const identity = owner.identity;
      // A source-less embedded run can own a source-less exec request. Keep the
      // explicit requester match for every other (including ancestral) owner.
      const requireOwnerMatch =
        !matchesEmbeddedRun ||
        identity.runId !== runId ||
        identity.sessionId !== embeddedRun.sessionId ||
        (identity.sessionKey !== canonicalAbortSessionKey && identity.sessionKey !== rawSessionKey);
      if (
        !identity.sessionKey ||
        !identity.sessionId ||
        !canRequesterAbortChatRun(identity, requester, { requireOwnerMatch })
      ) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "unauthorized"));
        return true;
      }
      if (
        !authorizeRunTarget({
          ...identity,
          sessionKey: identity.sessionKey,
          sessionId: identity.sessionId,
        })
      ) {
        return true;
      }
    }
  }
  if (matchesEmbeddedRun && abortSessionEntry && embeddedRun.sessionKey) {
    if (!authorizeRunTarget({ ...embeddedRun, sessionKey: embeddedRun.sessionKey })) {
      return true;
    }
    const { lifecycleRevision, startedAt } = abortSessionEntry;
    const { aborted, descendants } = await stopEmbeddedSessionRun({
      owner: embeddedRun,
      cfg: abortCfg,
      sessionKey: canonicalAbortSessionKey,
      agentId: abortAgentId,
      lifecycleRevision,
      assertCurrent,
      execCancellation: commands,
      hasChatController: () => context.chatAbortControllers.has(runId),
      persist: createSessionAbortPersistence({
        sessionKey: canonicalAbortSessionKey,
        agentId: abortAgentId,
        lifecycleRevision,
        startedAt,
        lifecycleGeneration: getAgentEventLifecycleGeneration(),
        assertCurrent,
      }),
    });
    if (aborted) {
      emitSessionsChanged(context, {
        sessionKey: canonicalAbortSessionKey,
        agentId: abortAgentId,
        reason: "abort",
      });
    }
    const error = descendantAbortError(descendants, "Parent run");
    if (error) {
      respond(false, undefined, error);
      return true;
    }
    await respondWithWorkerRuns(aborted || descendants?.execAborted ? [runId] : []);
    return true;
  }
  if (commands.owners.length > 0) {
    const descendants = await abortControlledSubagents({
      cfg: abortCfg,
      sessionKey: canonicalAbortSessionKey,
      agentId: abortAgentId,
      sessionId: abortSessionEntry?.sessionId,
      requesterTurnRunId: runId,
      lifecycleRevision: abortSessionEntry?.lifecycleRevision,
      execCancellation: commands,
      assertCurrent,
      beforeKill: () => {
        assertCurrent();
        if (context.chatAbortControllers.has(runId)) {
          throw new Error("Run changed before cancellation; retry Stop.");
        }
        return true;
      },
    });
    const error = descendantAbortError(descendants, "Parent run");
    if (error) {
      respond(false, undefined, error);
      return true;
    }
    await respondWithWorkerRuns(descendants?.execAborted ? [runId] : []);
    return true;
  }
  return false;
}
