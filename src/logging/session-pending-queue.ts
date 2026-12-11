import { getQueueState } from "../process/command-queue.state.js";
import { isSessionControllerSourceQueued } from "../sessions/session-controller.mailbox-source.js";
import { sessionControllers } from "../sessions/session-controller.storage.js";

export function readPendingQueueHealth() {
  const now = performance.now();
  let oldest = now;
  let depth = 0;
  for (const { queue } of getQueueState().lanes.values()) {
    depth += queue.length;
    oldest = Math.min(
      oldest,
      queue.foreground.head?.enqueuedAt ?? now,
      queue.normal.head?.enqueuedAt ?? now,
      queue.background.head?.enqueuedAt ?? now,
    );
  }
  for (const owner of sessionControllers.values()) {
    for (const input of owner.mailbox?.entries ?? []) {
      if (
        !input.retirementRequested &&
        !input.abortSignal.aborted &&
        isSessionControllerSourceQueued(input)
      ) {
        depth++;
        oldest = Math.min(oldest, input.reservedAt);
      }
    }
  }
  return { depth, maxWaitMs: Math.max(0, Math.floor(now - oldest)) };
}
