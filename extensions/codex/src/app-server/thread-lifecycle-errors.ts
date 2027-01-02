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

export class CodexThreadStillLoadedError extends AgentHarnessPreflightError {
  constructor(message: string) {
    super(`${message}. Disconnect other Codex clients that have this thread open, then retry`, {
      userMessage:
        "Your message did not run because this chat's Codex thread is still open with its previous settings. Disconnect any other Codex app or terminal that has it open, then resend your message.",
      summaryAsTitle: true,
    });
    this.name = "CodexThreadStillLoadedError";
  }
}

export class CodexThreadBindingConflictError extends Error {
  constructor(threadId: string, operation: string) {
    super(`Codex thread binding changed while ${operation}: ${threadId}`);
    this.name = "CodexThreadBindingConflictError";
  }
}

export class CodexThreadBackgroundCommandError extends AgentHarnessPreflightError {
  constructor(message: string) {
    super(message, {
      userMessage:
        "Your message did not run because a background command is still running. Wait for it to finish, or send /stop, then resend your message. /stop stops the session work you can control, including background services and child tasks.",
      summaryAsTitle: true,
    });
  }
}

export class CodexThreadArchivedError extends AgentHarnessPreflightError {
  constructor(threadId: string, cause: unknown) {
    super(`Codex thread is archived: ${threadId}`, {
      cause,
      userMessage: `This chat's Codex thread is archived, so your message did not run. To restore it, run codex unarchive ${threadId} in the Codex home this chat uses, then resend your message. Steps: https://docs.openclaw.ai/plugins/codex-harness#restore-an-archived-thread`,
      summaryAsTitle: true,
    });
    this.name = "CodexThreadArchivedError";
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
