import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import {
  hasOtherSendingRun,
  runProjectionsUnchanged,
  type ChatHistoryRunApplication,
} from "./chat-history-stream.ts";
import { getChatSessionProjection } from "./history-merge.ts";
import { adoptStartedChatRun } from "./run-lifecycle.ts";

// History recovery shares the cold tool reducer; the live dispatcher keeps its own pane boundary.
export { handleAgentEvent } from "./tool-stream.ts";

export function applyHistoryInFlightRun(params: ChatHistoryRunApplication): void {
  const {
    state,
    run,
    applyStream,
    sessionInfo,
    historyRun,
    previousRunProjections,
    runProjectionsBeforeApply,
    currentRunProjections,
    resetStream,
  } = params;
  const inFlightRunId = run?.runId?.trim();
  if (!inFlightRunId || !run) {
    return;
  }
  const projectedInFlightRun = currentRunProjections[inFlightRunId];
  const sameRunContinued =
    state.chatRunId === inFlightRunId &&
    projectedInFlightRun?.status === "streaming" &&
    runProjectionsUnchanged(previousRunProjections, currentRunProjections, inFlightRunId);
  const activeRunIds = sessionInfo?.activeRunIds;
  const inFlightRunIsActive =
    isSessionRunStateActive(sessionInfo ?? {}) &&
    (!Array.isArray(activeRunIds) || activeRunIds.includes(inFlightRunId)) &&
    (!projectedInFlightRun || projectedInFlightRun.status === "streaming");
  // Only a read issued while this pane still owned the old run can replace it.
  // The exact active set proves that custody ended, not how the old run finished.
  // A copied row, a late shared-read consumer, or a different session is not proof.
  const replacesOwnedRun = Boolean(
    state.chatRunId &&
    state.chatRunId !== inFlightRunId &&
    Array.isArray(activeRunIds) &&
    !activeRunIds.includes(state.chatRunId) &&
    historyRun?.runId === state.chatRunId &&
    historyRun.sessionId === sessionInfo?.sessionId &&
    historyRun.isCurrent() &&
    !hasOtherSendingRun(state, inFlightRunId),
  );
  const canAdoptInFlightRun =
    inFlightRunIsActive &&
    ((resetStream &&
      (!state.chatRunId || replacesOwnedRun) &&
      runProjectionsUnchanged(previousRunProjections, runProjectionsBeforeApply)) ||
      sameRunContinued);
  if (canAdoptInFlightRun) {
    // Canonical run projections change on every live delta or terminal.
    // Their identity fences ABA races where a run starts and finishes while
    // history is pending; the same live run retains its ordered text baseline.
    adoptStartedChatRun(state, inFlightRunId, Date.now());
    state.chatRunSessionAbortable = run?.sessionAbortable === true;
  }
  if (!inFlightRunIsActive || state.chatRunId !== inFlightRunId) {
    return;
  }
  const advancedDuringRead =
    previousRunProjections[inFlightRunId]?.messageRevision !==
    runProjectionsBeforeApply[inFlightRunId]?.messageRevision;
  // Keep payloads out of pending-read observations; sample the current live
  // projection only after adoption, then let the prepared wire cut choose text.
  applyStream?.(
    state,
    inFlightRunId,
    getChatSessionProjection(state).runs[inFlightRunId],
    replacesOwnedRun || !advancedDuringRead,
    params.observedRunActivity,
  );
}
