import { vi } from "vitest";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { readSessionEventTargetOperatorAuthority } from "../auto-reply/reply/session-event-target.js";
import type { QueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";

export async function persistYieldedRun(
  target: { sessionKey: string; sessionId: string },
  runId: string,
) {
  for (const event of [
    { ts: 100, data: { phase: "start", startedAt: 100 } },
    {
      ts: 120,
      data: {
        phase: "end",
        yielded: true,
        livenessState: "paused",
        stopReason: "end_turn",
      },
    },
  ]) {
    await persistGatewaySessionLifecycleEvent({
      sessionKey: target.sessionKey,
      event: { ...event, runId, sessionId: target.sessionId },
    });
  }
}

export function pendingYieldWake(requesterRunId: string, childRunId: string) {
  return {
    status: "pending" as const,
    attemptCount: 0,
    requesterYieldBatch: true as const,
    requesterRunId,
    batchRunIds: [childRunId],
  };
}

export function spyOnResumeSources(id: string) {
  const resumedSources: Array<QueuedOperatorRecoverySource | undefined> = [];
  const resume = vi
    .spyOn(sessionEvents, "enqueueSessionEventForHost")
    .mockImplementation((_text, options) => {
      resumedSources.push(
        captureQueuedOperatorRecoverySource(
          options.expectedTarget && readSessionEventTargetOperatorAuthority(options.expectedTarget),
        ),
      );
      return {
        accepted: Promise.resolve({ ok: true }),
        id,
        settled: Promise.resolve({
          status: "completed",
          executionStarted: true,
          delivered: false,
        }),
        cancel: () => false,
      };
    });
  return { resume, resumedSources };
}
