import {
  type ChatAbortDiagnosticReason,
  readAgentRunAbortCause,
} from "../agents/run-termination.js";

export function isRequestedChatStop(reason: ChatAbortDiagnosticReason | undefined): boolean {
  return reason === "user-stop" || reason === "rpc" || reason === "stop";
}

export function resolveChatAbortDiagnosticReason(
  signal: AbortSignal,
  entry?: { abortDiagnosticReason?: ChatAbortDiagnosticReason },
): ChatAbortDiagnosticReason {
  return entry?.abortDiagnosticReason ?? readAgentRunAbortCause(signal.reason);
}
