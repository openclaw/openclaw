import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import type { SessionObserverEvent, SessionObserverService } from "./session-observer-contract.js";

const MAX_PENDING_PROGRESS = 256;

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
    if (progress && pending >= MAX_PENDING_PROGRESS) {
      skipped++;
      return;
    }
    runInDetachedAsyncContext(() => {
      if (progress) {
        pending++;
      }
      const work = observer.handleEventAsync(event);
      void (progress ? work.finally(release) : work).catch(reportError);
    });
  };
}
