import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import {
  subagentStoppedWithGateway,
  subagentWorkerOutcomeStatus,
} from "./subagent-lifecycle-events.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import { isSameSubagentTask } from "./subagent-run-generation.js";

type SubagentSessionStartRecord = Pick<SubagentRunRecord, "sessionStartedAt"> & {
  execution: Pick<SubagentRunRecord["execution"], "startedAt">;
};
type SubagentSessionRuntimeRecord = Pick<SubagentRunRecord, "accumulatedRuntimeMs"> & {
  execution: Pick<SubagentRunRecord["execution"], "startedAt" | "endedAt">;
};
type SubagentSessionStatusRecord = Pick<
  SubagentRunRecord,
  "endedReason" | "pauseReason" | "taskRunId" | "swarmRunId"
> & {
  collectorCompletion?: Pick<NonNullable<SubagentRunRecord["collectorCompletion"]>, "status">;
  delivery?: Pick<NonNullable<SubagentRunRecord["delivery"]>, "status" | "disposition">;
  execution: Pick<SubagentRunRecord["execution"], "status" | "endedAt" | "outcome">;
};

export function getSubagentSessionStartedAt(
  entry: SubagentSessionStartRecord | null | undefined,
): number | undefined {
  return asFiniteNumber(entry?.sessionStartedAt) ?? asFiniteNumber(entry?.execution.startedAt);
}

export function getSubagentSessionRuntimeMs(
  entry: SubagentSessionRuntimeRecord | null | undefined,
  now = Date.now(),
): number | undefined {
  if (!entry) {
    return undefined;
  }

  const accumulatedRuntimeMs = Math.max(0, asFiniteNumber(entry.accumulatedRuntimeMs) ?? 0);

  const startedAt = asFiniteNumber(entry.execution.startedAt);
  if (startedAt === undefined) {
    return accumulatedRuntimeMs > 0 ? accumulatedRuntimeMs : undefined;
  }

  const currentRunEndedAt = asFiniteNumber(entry.execution.endedAt) ?? now;
  return Math.max(0, accumulatedRuntimeMs + Math.max(0, currentRunEndedAt - startedAt));
}

export function resolveSubagentSessionStatus(
  entry: SubagentSessionStatusRecord | null | undefined,
): "queued" | "running" | "interrupted" | "killed" | "failed" | "timeout" | "done" | undefined {
  if (!entry) {
    return undefined;
  }
  if (!entry.execution.endedAt) {
    if (entry.execution.status === "interrupted") {
      return "interrupted";
    }
    return entry.execution.status === "queued" ? "queued" : "running";
  }
  const ended = subagentWorkerOutcomeStatus(entry.endedReason, entry.execution.outcome);
  return ended === "killed" || ended === "interrupted" || ended === "timeout"
    ? ended
    : ended === "error"
      ? "failed"
      : "done";
}

export function resolveSubagentVisibleStatus(
  entry: SubagentSessionStatusRecord | null | undefined,
) {
  const status = resolveSubagentSessionStatus(entry);
  return status === "failed" && subagentStoppedWithGateway(entry?.execution.outcome)
    ? "interrupted"
    : status;
}

export function isSubagentRunPausedForContinuation(entry: SubagentSessionStatusRecord): boolean {
  if (!isSubagentPausedByYield(entry)) {
    return false;
  }
  const status = resolveSubagentSessionStatus(entry);
  return (
    status !== "killed" && status !== "failed" && status !== "timeout" && status !== "interrupted"
  );
}

export function resolveSubagentCollectorCompletion(
  entry: Pick<SubagentRunRecord, "taskRunId" | "swarmRunId" | "collectorCompletion">,
) {
  return entry.taskRunId &&
    entry.swarmRunId &&
    !isSameSubagentTask({ runId: entry.taskRunId }, { runId: entry.swarmRunId })
    ? undefined
    : entry.collectorCompletion;
}

export function resolveSubagentDisplayStatus(
  entry: SubagentSessionStatusRecord,
  pendingDescendants = 0,
): string {
  const status =
    (entry.execution.endedAt ? resolveSubagentCollectorCompletion(entry)?.status : undefined) ??
    resolveSubagentVisibleStatus(entry) ??
    "done";
  const pending = Math.max(0, pendingDescendants);
  const waiting = `waiting on ${pending} ${pending === 1 ? "child" : "children"}`;
  if (isSubagentRunPausedForContinuation(entry)) {
    return pending > 0 ? waiting : "waiting for external continuation";
  }
  if (pending > 0) {
    return status === "running" || status === "done"
      ? `active (${waiting})`
      : `${status} (${waiting})`;
  }
  return status;
}
