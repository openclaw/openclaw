import {
  AgentHarnessPreflightError,
  formatErrorMessage,
} from "openclaw/plugin-sdk/agent-harness-runtime";
export class CodexThreadStartRequestError extends Error {
  constructor(cause: unknown) {
    super(`thread/start: ${formatErrorMessage(cause)}`, { cause });
    this.name = "CodexThreadStartRequestError";
  }
}

export class CodexThreadClientReplacementError extends AgentHarnessPreflightError {
  constructor() {
    super(
      "Codex did not confirm unloading its previous configuration after a settled failure; a fresh client is required.",
    );
    this.name = "CodexThreadClientReplacementError";
  }
}

export class CodexThreadBindingConflictError extends Error {
  constructor(threadId: string, operation: string) {
    super(`Codex thread binding changed while ${operation}: ${threadId}`);
    this.name = "CodexThreadBindingConflictError";
  }
}

const NATIVE_THREAD_BUSY_CODE = "NATIVE_THREAD_BUSY";

export class CodexThreadBusyError extends AgentHarnessPreflightError {
  override readonly code = NATIVE_THREAD_BUSY_CODE;
}

export class CodexAdoptedThreadActiveError extends AgentHarnessPreflightError {
  override readonly code?: string;

  constructor(message?: string, options?: { userMessage?: string }) {
    super(
      message ??
        "Codex session became active in another runner; wait for it to finish before continuing",
      options,
    );
    this.name = "CodexAdoptedThreadActiveError";
    this.code = message === undefined ? NATIVE_THREAD_BUSY_CODE : undefined;
  }
}

// Converts an aborted lifecycle signal into the error its caller observes.
export function codexThreadLifecycleAbortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const error = new Error(
    typeof reason === "string" && reason.length > 0
      ? reason
      : "codex app-server thread lifecycle aborted",
  );
  error.name = "AbortError";
  return error;
}
