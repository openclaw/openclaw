import { isDeepStrictEqual } from "node:util";
import { findSessionControllerOperationByRunId } from "../../../sessions/session-controller.queries.js";
import { AGENT_RUN_TERMINAL_RETRY_GRACE_MS } from "../../agent-run-terminal-outcome.js";
import {
  SUBAGENT_ENDED_REASON_COMPLETE,
  SUBAGENT_ENDED_REASON_ERROR,
  SUBAGENT_ENDED_REASON_KILLED,
} from "./subagent-lifecycle-events.js";
import { getCurrentSubagentRunOwner } from "./subagent-registry-memory.js";
import type { SubagentCompletionRequest, SubagentRunRecord } from "./subagent-registry.types.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import { isSameSubagentRunOwner } from "./subagent-run-generation.js";
import { resolveSubagentRunDeadlineMs } from "./subagent-run-timeout.js";

const PENDING_LIFECYCLE_TERMINAL_TTL_MS = 5 * 60_000;

type PendingLifecycleKind = "error" | "timeout";

type PendingLifecycleParams = {
  runId: string;
  expectedEntry: SubagentRunRecord;
  endedAt: number;
  startedAt?: number;
  cancellation?: true;
  error?: string;
  terminalReply?: SubagentCompletionRequest["terminalReply"];
};

type PendingLifecycleTerminal = PendingLifecycleParams & {
  kind: PendingLifecycleKind;
  timer: NodeJS.Timeout;
  dispatch: () => boolean;
};

export function createPendingLifecycleScheduler(params: {
  runs: Map<string, SubagentRunRecord>;
  completeInBackground: (completion: SubagentCompletionRequest, source: string) => void;
}) {
  const pendingByRunId = new Map<string, PendingLifecycleTerminal>();

  function clearKind(runId: string, kind?: PendingLifecycleKind) {
    const pending = pendingByRunId.get(runId);
    if (!pending || (kind && pending.kind !== kind)) {
      return;
    }
    clearTimeout(pending.timer);
    pendingByRunId.delete(runId);
  }

  const canComplete = (
    kind: PendingLifecycleKind,
    entry: SubagentRunRecord,
    expected: SubagentRunRecord,
  ) =>
    entry.execution.startedAt === expected.execution.startedAt &&
    !isSubagentPausedByYield(entry) &&
    entry.execution.outcome?.status !== "ok" &&
    (kind !== "error" || entry.endedReason !== SUBAGENT_ENDED_REASON_COMPLETE);

  function schedule(kind: PendingLifecycleKind, scheduleParams: PendingLifecycleParams) {
    const selected = scheduleParams.expectedEntry;
    const currentAtSchedule = getCurrentSubagentRunOwner(params.runs, selected);
    if (!currentAtSchedule || !canComplete(kind, currentAtSchedule, selected)) {
      return;
    }
    clearKind(scheduleParams.runId);
    const dispatch = () => {
      const pending = pendingByRunId.get(scheduleParams.runId);
      if (!pending || pending.dispatch !== dispatch) {
        return false;
      }
      clearKind(scheduleParams.runId);
      const entry = getCurrentSubagentRunOwner(params.runs, pending.expectedEntry);
      if (!entry || !canComplete(kind, entry, pending.expectedEntry)) {
        return false;
      }
      let publication: Pick<SubagentRunRecord, "execution" | "endedReason"> | undefined;
      const isCurrent = () => {
        const current = getCurrentSubagentRunOwner(params.runs, pending.expectedEntry);
        return (
          current !== undefined &&
          !isSubagentPausedByYield(current) &&
          (publication
            ? current.endedReason === publication.endedReason &&
              isDeepStrictEqual(current.execution, publication.execution)
            : canComplete(kind, current, pending.expectedEntry))
        );
      };
      params.completeInBackground(
        {
          runId: entry.runId,
          expectedEntry: entry,
          recoveryCurrent: {
            prepare: async () => isCurrent(),
            isHostCurrent: isCurrent,
            onPublished: ({ execution, endedReason }) => {
              publication = { execution, endedReason };
            },
          },
          endedAt: pending.endedAt,
          outcome:
            kind === "timeout"
              ? { status: "timeout" }
              : {
                  status: "error",
                  error: pending.cancellation ? "subagent run terminated" : pending.error,
                },
          reason: pending.cancellation
            ? SUBAGENT_ENDED_REASON_KILLED
            : kind === "error"
              ? SUBAGENT_ENDED_REASON_ERROR
              : SUBAGENT_ENDED_REASON_COMPLETE,
          sendFarewell: true,
          accountId: entry.requesterOrigin?.accountId,
          triggerCleanup: true,
          startedAt: pending.startedAt,
          terminalReply: pending.terminalReply,
        },
        pending.cancellation ? "lifecycle-cancellation-grace" : `lifecycle-${kind}-grace`,
      );
      return true;
    };
    const timer = setTimeout(dispatch, AGENT_RUN_TERMINAL_RETRY_GRACE_MS);
    timer.unref();
    pendingByRunId.set(scheduleParams.runId, { ...scheduleParams, kind, timer, dispatch });
  }

  return {
    clear: clearKind,
    settleDeadlineTimeout(this: void, entry: SubagentRunRecord) {
      const pending = pendingByRunId.get(entry.runId);
      if (
        pending?.kind !== "timeout" ||
        !isSameSubagentRunOwner(entry, pending.expectedEntry) ||
        findSessionControllerOperationByRunId(entry.runId)?.key === entry.childSessionKey
      ) {
        return false;
      }
      const deadline = resolveSubagentRunDeadlineMs(entry, pending.startedAt);
      return deadline !== undefined && pending.endedAt >= deadline && pending.dispatch();
    },
    clearPriorAttempt: (runId: string) => {
      const pending = pendingByRunId.get(runId);
      const current = params.runs.get(runId);
      if (
        pending &&
        current &&
        pending.expectedEntry.execution.startedAt !== current.execution.startedAt
      ) {
        clearKind(runId);
      }
    },
    clearError: (runId: string) => clearKind(runId, "error"),
    clearTimeout: (runId: string) => clearKind(runId, "timeout"),
    clearAll() {
      pendingByRunId.forEach(({ timer }) => clearTimeout(timer));
      pendingByRunId.clear();
    },
    scheduleCancellation: (scheduleParams: Parameters<typeof schedule>[1]) =>
      schedule("error", { ...scheduleParams, cancellation: true }),
    scheduleError: (scheduleParams: Parameters<typeof schedule>[1]) =>
      schedule("error", scheduleParams),
    scheduleTimeout: (scheduleParams: Parameters<typeof schedule>[1]) =>
      schedule("timeout", scheduleParams),
    sweepExpired(now: number) {
      for (const [runId, pending] of pendingByRunId) {
        if (now - pending.endedAt > PENDING_LIFECYCLE_TERMINAL_TTL_MS) {
          clearKind(runId, pending.kind);
        }
      }
    },
  };
}
