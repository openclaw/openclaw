import { diagnosticLogger as diag } from "../logging/diagnostic-runtime.js";
import { isIncognitoDiagnosticSession } from "../logging/diagnostic-session-state.js";
import type { ReplyOperation } from "./session-controller.contracts.js";
import type { SessionWatchdogDecision } from "./session-controller.watchdog-state.js";

const steps = new WeakMap<
  ReplyOperation,
  { name: string; atMs: number; readTerminalWriteWaits?: () => readonly string[] }
>();

export function markReplyRunStep(
  operation: ReplyOperation | undefined,
  name: string,
  readTerminalWriteWaits?: () => readonly string[],
): void {
  if (operation) {
    steps.set(operation, { name, atMs: Date.now(), readTerminalWriteWaits });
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

export function logReplyWatchdog(
  operation: ReplyOperation,
  decision: SessionWatchdogDecision,
  cleanup?: ReplyWatchdogCleanupFacts,
) {
  if (isIncognitoDiagnosticSession({ sessionId: operation.sessionId, sessionKey: operation.key })) {
    return;
  }
  const at = Date.now();
  const step = steps.get(operation);
  const terminalWriteWaits = step?.readTerminalWriteWaits?.();
  const { lastProgressReason, semanticProgressAtMs } = operation.watchdog.snapshot(at);
  diag.warn(
    `reply watchdog: sessionKey=${operation.key} action=${decision.action} reason=${decision.reason}` +
      ` step=${step ? `${step.name} stepMs=${at - step.atMs}` : "none"}` +
      (terminalWriteWaits ? ` terminalWriteWait=${terminalWriteWaits.join(",") || "none"}` : "") +
      ` lastProgress=${lastProgressReason ?? "none"} sinceProgressMs=${at - semanticProgressAtMs}` +
      (decision.action === "blocked" && cleanup
        ? ` operationPhase=${cleanup.operationPhase} executionStarted=${cleanup.executionStarted}` +
          ` producerFences=${cleanup.producerFences} cleanup=${cleanup.cleanup ?? "none"}` +
          ` cleanupFailures=${cleanup.cleanupFailures}`
        : ""),
  );
}
