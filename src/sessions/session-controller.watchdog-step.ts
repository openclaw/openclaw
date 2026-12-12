import { diagnosticLogger as diag } from "../logging/diagnostic-runtime.js";
import { isIncognitoDiagnosticSession } from "../logging/diagnostic-session-state.js";
import type { ReplyOperation } from "./session-controller.contracts.js";
import type { SessionWatchdogDecision } from "./session-controller.watchdog-state.js";

// Diagnostics only: the after-answer step a reply run last entered. No watchdog decision reads it.
const steps = new WeakMap<ReplyOperation, { name: string; atMs: number }>();

/** Records the after-answer step a reply run entered, so a stall log can name it. */
export function markReplyRunStep(operation: ReplyOperation | undefined, name: string): void {
  if (operation) {
    steps.set(operation, { name, atMs: Date.now() });
  }
}

/** Why forced cleanup could not retire the owner; counts and phases only. */
export type ReplyWatchdogCleanupFacts = {
  operationPhase: string;
  executionStarted: boolean;
  producerFences: number;
  cleanup?: "pending" | "returned" | "threw";
  cleanupFailures: number;
};

/** Logs a watchdog stop, cleanup expiry or block with step names and ages only, never content. */
export function logReplyWatchdog(
  operation: ReplyOperation,
  decision: SessionWatchdogDecision,
  cleanup?: ReplyWatchdogCleanupFacts,
) {
  // Incognito sessions write no diagnostic warnings.
  if (isIncognitoDiagnosticSession({ sessionId: operation.sessionId, sessionKey: operation.key })) {
    return;
  }
  const at = Date.now();
  const step = steps.get(operation);
  const { lastProgressReason, semanticProgressAtMs } = operation.watchdog.snapshot(at);
  diag.warn(
    `reply watchdog: sessionKey=${operation.key} action=${decision.action} reason=${decision.reason}` +
      ` step=${step ? `${step.name} stepMs=${at - step.atMs}` : "none"}` +
      ` lastProgress=${lastProgressReason ?? "none"} sinceProgressMs=${at - semanticProgressAtMs}` +
      (decision.action === "blocked" && cleanup
        ? ` operationPhase=${cleanup.operationPhase} executionStarted=${cleanup.executionStarted}` +
          ` producerFences=${cleanup.producerFences} cleanup=${cleanup.cleanup ?? "none"}` +
          ` cleanupFailures=${cleanup.cleanupFailures}`
        : ""),
  );
}
