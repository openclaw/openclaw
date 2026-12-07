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

// Documented harness preflight code: this attempt refused before sending a native turn
// because the thread was busy, so the host may retry the same run once the thread frees.
const NATIVE_THREAD_BUSY_CODE = "NATIVE_THREAD_BUSY";

/** Another run still owns the native thread; no turn was sent for this attempt. */
export class CodexThreadBusyError extends AgentHarnessPreflightError {
  override readonly code = NATIVE_THREAD_BUSY_CODE;

  constructor(message: string) {
    super(message);
  }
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
    // Only the plain busy refusal is certified; restart and reconnect variants stay terminal.
    this.code = message === undefined ? NATIVE_THREAD_BUSY_CODE : undefined;
  }
}
