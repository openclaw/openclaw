import {
  type ChatAbortDiagnosticReason,
  readAgentRunAbortCause,
} from "../agents/run-termination.js";

/** The owner's recorded cause, else the cause the abort reason carries. */
export function resolveChatAbortDiagnosticReason(
  signal: AbortSignal,
  entry?: { abortDiagnosticReason?: ChatAbortDiagnosticReason },
): ChatAbortDiagnosticReason {
  return entry?.abortDiagnosticReason ?? readAgentRunAbortCause(signal.reason);
}
