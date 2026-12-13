import type { ActiveEmbeddedRunOwner } from "../../agents/embedded-agent-runner/runs.js";
import { isSessionDeliveryGenerationRevokedError } from "../../config/sessions/session-delivery-generation-errors.js";
import {
  acquireTranscriptLease,
  type TranscriptLease,
} from "../../config/sessions/transcript-lease.js";
import { assertAgentRunLifecycleGenerationCurrent } from "../../infra/agent-events.js";
import type { ChatRef } from "../../sessions/chat-ref.js";
import { recordYieldedAgentJobStop } from "../agent-turn/agent-job.js";
import { persistGatewaySessionLifecycleEvent } from "../session-lifecycle-state.js";

/** Capture the session writer and lifecycle generation before cancellation can yield. */
export function createSessionAbortPersistence(params: {
  sessionKey: string;
  agentId?: string;
  lifecycleRevision?: string;
  startedAt?: number;
  lifecycleGeneration: string;
  stopReason?: string;
  assertCurrent?: () => void;
}) {
  return async (
    owner: Pick<ActiveEmbeddedRunOwner, "runId" | "sessionId" | "startedAtMs">,
    yielded?: { chat: ChatRef; lifecycleRevision?: string; publish: () => void },
  ) => {
    const endedAt = Date.now();
    const event = {
      runId: owner.runId,
      sessionId: owner.sessionId,
      lifecycleGeneration: params.lifecycleGeneration,
      ts: endedAt,
      data: {
        phase: "end",
        status: "cancelled",
        aborted: true,
        stopReason: params.stopReason ?? "rpc",
        startedAt: owner.startedAtMs ?? (yielded ? undefined : params.startedAt),
        endedAt,
      },
    };
    if (yielded) {
      // Retiring the wake stops its job, even if compaction replaced the transcript.
      assertAgentRunLifecycleGenerationCurrent(params.lifecycleGeneration);
      recordYieldedAgentJobStop(yielded.chat, event);
      let lease: TranscriptLease | undefined;
      try {
        lease = await acquireTranscriptLease(
          yielded.chat,
          { sessionId: owner.sessionId, lifecycleRevision: yielded.lifecycleRevision },
          { exact: "lifecycle" },
        );
        lease.assertCurrent();
        yielded.publish();
      } catch (error) {
        // Do not wake a reset or recreated chat about the old job.
        if (!isSessionDeliveryGenerationRevokedError(error)) {
          throw error;
        }
      } finally {
        lease?.release();
      }
    }
    // Only the original physical writer may change the row.
    await persistGatewaySessionLifecycleEvent({
      sessionKey: yielded?.chat.sessionKey ?? params.sessionKey,
      agentId: yielded?.chat.agentId ?? params.agentId,
      event,
      assertCommitAllowed: () => {
        params.assertCurrent?.();
        assertAgentRunLifecycleGenerationCurrent(params.lifecycleGeneration);
      },
      expectedWriter: {
        ...(yielded ? { requireYielded: true } : {}),
        runId: owner.runId,
        sessionId: owner.sessionId,
        lifecycleRevision: yielded ? yielded.lifecycleRevision : params.lifecycleRevision,
      },
    });
  };
}
