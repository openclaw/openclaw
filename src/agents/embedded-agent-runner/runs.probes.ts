import { diagnosticLogger as diag } from "../../logging/diagnostic-runtime.js";
import type { EmbeddedAgentQueueHandle } from "../../sessions/session-controller.contracts.js";

type CompactionProbe = { isCompacting?: () => boolean };
const reportedCompactingProbeFailures = new WeakSet<CompactionProbe>();

export function isEmbeddedRunHandleInProgress(
  handle: EmbeddedAgentQueueHandle | undefined,
): handle is EmbeddedAgentQueueHandle {
  try {
    return handle ? !handle.isAborted?.() : false;
  } catch {
    return true;
  }
}

export function isEmbeddedRunHandleAbortable(
  sessionId: string,
  handle: EmbeddedAgentQueueHandle,
  mode: "all" | "compacting" = "all",
): boolean {
  if (mode === "compacting" && isEmbeddedRunHandleCompacting(sessionId, handle) !== true) {
    return false;
  }
  try {
    return handle.isAbortable?.() !== false;
  } catch (err) {
    diag.warn(
      `abort failed: sessionId=${sessionId} reason=abortable_check_failed err=${String(err)}`,
    );
    return false;
  }
}

export function isEmbeddedRunHandleCompacting(
  sessionId: string,
  handle: CompactionProbe,
): boolean | undefined {
  try {
    return handle.isCompacting?.() ?? false;
  } catch (err) {
    if (!reportedCompactingProbeFailures.has(handle)) {
      reportedCompactingProbeFailures.add(handle);
      diag.warn(
        `embedded run state check failed: sessionId=${sessionId} reason=compacting_check_failed err=${String(err)}`,
      );
    }
    return undefined;
  }
}

export function resolveEmbeddedRunCompactionSteeringRejection(
  sessionId: string,
  handle: CompactionProbe & Pick<EmbeddedAgentQueueHandle, "messageInjectionV2">,
): "compaction_in_progress" | "compaction_state_unavailable" | undefined {
  const compacting = isEmbeddedRunHandleCompacting(sessionId, handle);
  return compacting === undefined
    ? "compaction_state_unavailable"
    : compacting && handle.messageInjectionV2?.version !== 2
      ? "compaction_in_progress"
      : undefined;
}
