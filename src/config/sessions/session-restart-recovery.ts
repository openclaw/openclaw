import {
  getAgentRunContext,
  hasAgentRunContextExecutionOwner,
} from "../../infra/agent-run-registry.js";
import type { ChatRef } from "../../sessions/chat-ref.js";
import { readSessionEntryReadOnlyInWorker } from "./session-entry-read-runtime.js";
import type { InternalSessionEntry } from "./types.js";

type RestartResumeMarker = NonNullable<InternalSessionEntry["resumeAfterRestart"]>;

/** Capture provenance and the notice from the same live execution, using the row being marked. */
export function prepareLiveRestartResumeMarker(
  chat: ChatRef,
  entry: Pick<InternalSessionEntry, "sessionId" | "lifecycleRunId" | "resumeAfterRestart">,
  fields: Omit<RestartResumeMarker, "sourceRunId">,
) {
  const runId = entry.lifecycleRunId;
  const run =
    runId && hasAgentRunContextExecutionOwner(runId) ? getAgentRunContext(runId) : undefined;
  const live =
    run?.agentId === chat.agentId &&
    run.sessionKey === chat.sessionKey &&
    run.sessionId === entry.sessionId
      ? run
      : undefined;
  const sourceRunId = live ? runId : !runId ? entry.resumeAfterRestart?.sourceRunId : undefined;
  const marker: RestartResumeMarker = {
    ...fields,
    ...(sourceRunId ? { sourceRunId } : {}),
    operatorSource: fields.operatorSource ?? entry.resumeAfterRestart?.operatorSource,
  };
  return { marker, notice: live?.onRestartResumeSaved };
}

/** Read committed reply-recovery custody for this execution and session incarnation. */
export async function hasSessionRestartResume(
  target: { agentId: string; sessionKey: string; storePath: string; sessionId: string },
  runId: string | undefined,
): Promise<boolean> {
  if (!runId) {
    return false;
  }
  const entry = await readSessionEntryReadOnlyInWorker({ ...target, readConsistency: "latest" });
  const marker = entry?.resumeAfterRestart;
  return (
    entry?.sessionId === target.sessionId &&
    marker?.resumeTurn !== false &&
    marker?.sourceRunId === runId
  );
}

/** Only a settled marker for this run can relinquish turn replay; queued inputs remain owned. */
export function completedRestartMarker(
  entry: InternalSessionEntry,
): RestartResumeMarker | undefined {
  const marker = entry.resumeAfterRestart;
  return !entry.pendingFinalDelivery &&
    entry.status === "done" &&
    marker?.sourceRunId !== undefined &&
    marker.sourceRunId === entry.lastRunId
    ? marker
    : undefined;
}

/** Delivery evidence must cover the recovery source and the current lifecycle, not a previous reply. */
export function hasCompletedRestartDelivery(
  entry: InternalSessionEntry,
  orphanedRun: boolean,
): boolean {
  const source = orphanedRun ? entry.lifecycleRunId : entry.resumeAfterRestart?.sourceRunId;
  const final = entry.pendingFinalDelivery;
  return Boolean(
    source &&
    source === (entry.lifecycleRunId ?? entry.lastRunId) &&
    final?.sourceRunId === source &&
    final.deliveries?.length &&
    final.deliveries.every(
      (delivery) => delivery.state !== "prepared" && delivery.state !== "suppressed",
    ),
  );
}

/** Once a restart selection has multiple or unknown owners, later observations cannot restore provenance. */
export function mergeRestartSource(
  currentRunId: string | undefined,
  incomingRunId: string | undefined,
): string | undefined {
  return currentRunId === incomingRunId ? currentRunId : undefined;
}

/** A selected completion is conclusive only without a live lifecycle or conflicting writer. */
export function hasCompletedRestartSelection(
  entry: InternalSessionEntry,
  sourceRunId: string | undefined,
): boolean {
  return Boolean(
    sourceRunId &&
    entry.status === "done" &&
    entry.lastRunId === sourceRunId &&
    !entry.lifecycleRunId &&
    (!entry.activeWriterRunId || entry.activeWriterRunId === sourceRunId),
  );
}
