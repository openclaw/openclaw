import {
  type ChatAbortDiagnosticReason,
  readAgentRunAbortCause,
} from "../agents/run-termination.js";

export function resolveChatAbortDiagnosticReason(
  signal: AbortSignal,
  entry?: { abortDiagnosticReason?: ChatAbortDiagnosticReason },
): ChatAbortDiagnosticReason {
  return entry?.abortDiagnosticReason ?? readAgentRunAbortCause(signal.reason);
}
