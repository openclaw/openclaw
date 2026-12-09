import { emitDiagnosticEvent } from "./diagnostic-events.js";

/** One timer per human input, shared by every send path that can publish its first visible reply. */
export function createFirstVisibleReplyTimer(
  channel: string,
  receivedAtMs = Date.now(),
): () => void {
  let recorded = false;
  return () => {
    if (recorded) {
      return;
    }
    recorded = true;
    emitDiagnosticEvent({
      type: "message.first_visible_reply",
      channel,
      durationMs: Math.max(0, Date.now() - receivedAtMs),
    });
  };
}
