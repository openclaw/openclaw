import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { ToolErrorSummary } from "./tool-error-summary.js";

type ToolTerminalState = {
  lastToolError?: ToolErrorSummary;
};

/** Track the run's last tool failure until successful execution recovers it. */
export function createToolErrorState() {
  let lastToolError: ToolErrorSummary | undefined;
  let recoverOnOtherSuccess = false;
  const terminalState = (): ToolTerminalState => (lastToolError ? { lastToolError } : {});

  return {
    read: terminalState,
    recordFailure(failure: ToolErrorSummary, canRecoverOnOtherSuccess = false) {
      lastToolError = failure;
      recoverOnOtherSuccess = canRecoverOnOtherSuccess;
      return terminalState();
    },
    recordSuccess(toolName: string, executionStarted = true) {
      if (
        lastToolError &&
        ((recoverOnOtherSuccess && executionStarted) ||
          normalizeLowercaseStringOrEmpty(lastToolError.toolName) ===
            normalizeLowercaseStringOrEmpty(toolName))
      ) {
        lastToolError = undefined;
        recoverOnOtherSuccess = false;
      }
      return terminalState();
    },
  };
}
