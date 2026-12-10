import { emitDiagnosticEvent } from "./diagnostic-events.js";

export function createFirstVisibleReplyTimer(
  channel: string,
  receivedAtMs?: number,
  now: () => number = Date.now,
): () => void {
  const start = receivedAtMs ?? now();
  let recorded = false;
  return () => {
    if (recorded) {
      return;
    }
    recorded = true;
    emitDiagnosticEvent({
      type: "message.first_visible_reply",
      channel,
      durationMs: Math.max(0, now() - start),
    });
  };
}
