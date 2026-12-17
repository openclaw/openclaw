import type { SessionObserverEvent, SessionObserverService } from "./session-observer-contract.js";

export function createSessionObserverEventSink(
  observer: Pick<SessionObserverService, "handleEventAsync">,
  reportError: (error: unknown) => void,
) {
  return (event: SessionObserverEvent) => {
    void observer.handleEventAsync(event).catch(reportError);
  };
}
