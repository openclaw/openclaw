import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import type { SessionObserverEvent, SessionObserverService } from "./session-observer-contract.js";

const MAX_PENDING_PROGRESS = 256;
// Leave the last quarter for status changes, including tool starts and results.
const ACTIVITY_ONLY_LIMIT = (MAX_PENDING_PROGRESS * 3) / 4;

function requiresDelivery({ stream, data }: SessionObserverEvent) {
  if (stream === "lifecycle") {
    return data.phase === "start" || data.phase === "end" || data.phase === "error";
  }
  return (
    stream === "item" &&
    data.kind === "preamble" &&
    typeof data.progressText === "string" &&
    (data.phase === "end" || data.phase === undefined)
  );
}

export function createSessionObserverEventSink(
  observer: Pick<SessionObserverService, "handleEventAsync">,
  reportError: (error: unknown) => void,
  reportOverflow?: (skipped: number) => void,
) {
  let pending = 0;
  let skipped = 0;
  const reservedUpdates = new Set<string>();
  const release = () => {
    pending--;
    if (skipped && pending <= MAX_PENDING_PROGRESS / 2) {
      const count = skipped;
      skipped = 0;
      reportOverflow?.(count);
    }
  };
  return (event: SessionObserverEvent) => {
    const progress = !requiresDelivery(event);
    const activityOnly =
      event.stream === "usage" ||
      event.stream === "thinking" ||
      // A later cumulative snapshot can refresh the answer. Keep replacements
      // and standalone text or delta events eligible for the reserve.
      (event.stream === "assistant" &&
        event.data.replace !== true &&
        typeof event.data.text === "string" &&
        event.data.text.length > 0 &&
        typeof event.data.delta === "string" &&
        event.data.delta.length > 0) ||
      (event.stream === "tool" && event.data.phase === "update") ||
      (event.stream === "command_output" && event.data.phase === "delta");
    const limit = activityOnly ? ACTIVITY_ONLY_LIMIT : MAX_PENDING_PROGRESS;
    if (progress && pending >= limit) {
      skipped++;
      return;
    }
    // A viewer can subscribe mid-command. Keep the first running update in the
    // reserve, but not repeated refreshes while that update is still pending.
    let onSettled = release;
    if (
      pending >= ACTIVITY_ONLY_LIMIT &&
      event.stream === "item" &&
      event.data.kind === "tool" &&
      event.data.phase === "update" &&
      event.data.status === "running" &&
      typeof event.data.itemId === "string"
    ) {
      const key = JSON.stringify([event.sessionKey, event.agentId, event.runId, event.data.itemId]);
      if (reservedUpdates.has(key)) {
        skipped++;
        return;
      }
      reservedUpdates.add(key);
      onSettled = () => {
        reservedUpdates.delete(key);
        release();
      };
    }
    runInDetachedAsyncContext(() => {
      if (progress) {
        pending++;
      }
      const work = observer.handleEventAsync(event);
      const completion = progress
        ? work.then(onSettled, (error: unknown) => {
            onSettled();
            throw error;
          })
        : work;
      void completion.catch(reportError);
    });
  };
}
