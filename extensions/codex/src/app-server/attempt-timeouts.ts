import { AgentHarnessPreflightError } from "openclaw/plugin-sdk/agent-harness-registration";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTimeoutMs, resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import type { CodexAppServerClient } from "./client.js";
import { codexPrewriteRejectionCause } from "./rpc-error.js";

const CODEX_APP_SERVER_STARTUP_TIMEOUT_FLOOR_MS = 100;
const CODEX_APP_SERVER_STARTUP_REQUEST_TIMEOUT_MULTIPLE = 10;
export const TURN_TERMINAL_SETTLEMENT_TIMEOUT_MS = 2 * 60_000;
export const TURN_FINALIZE_DRAIN_ABORT_GRACE_MS = 5_000;

export const CODEX_APP_SERVER_INITIALIZE_TIMEOUT_MESSAGE = "codex app-server initialize timed out";

type CodexAppServerStartupErrorReason = "aborted" | "timed_out";

export class CodexAppServerStartupError extends Error {
  readonly code = "CODEX_APP_SERVER_STARTUP_CANCELLED";

  constructor(
    readonly reason: CodexAppServerStartupErrorReason,
    message = reason === "timed_out"
      ? "codex app-server startup timed out"
      : "codex app-server startup aborted",
  ) {
    super(message);
    this.name = "CodexAppServerStartupError";
  }
}

export class CodexPrewriteHandoffTimeoutError extends AgentHarnessPreflightError {
  override readonly code: CodexAppServerStartupError["code"];
  readonly reason = "timed_out";

  constructor(timeout: CodexAppServerStartupError) {
    const message =
      "Codex couldn't confirm that the previous turn had closed. Wait a moment, then continue in this chat.";
    super(message, { cause: timeout, userMessage: message, summaryAsTitle: true });
    this.code = timeout.code;
  }
}

export function buildCodexAppServerInitializeTimeoutError(
  client: CodexAppServerClient | undefined,
): CodexAppServerStartupError {
  const stderr = client?.getStderrDiagnostic();
  return new CodexAppServerStartupError(
    "timed_out",
    stderr
      ? `${CODEX_APP_SERVER_INITIALIZE_TIMEOUT_MESSAGE}; stderr=${JSON.stringify(stderr)}`
      : CODEX_APP_SERVER_INITIALIZE_TIMEOUT_MESSAGE,
  );
}

export function isCodexAppServerStartupError(
  error: unknown,
  reason?: CodexAppServerStartupErrorReason,
): boolean {
  const cause = codexPrewriteRejectionCause(error);
  return (
    cause instanceof Error &&
    "code" in cause &&
    cause.code === "CODEX_APP_SERVER_STARTUP_CANCELLED" &&
    "reason" in cause &&
    (cause.reason === "aborted" || cause.reason === "timed_out") &&
    (reason === undefined || cause.reason === reason)
  );
}

export async function withCodexStartupTimeout<T>(params: {
  timeoutMs: number;
  signal: AbortSignal;
  onTimeout?: () => void | Promise<void>;
  operation: () => Promise<T>;
}): Promise<T> {
  if (params.signal.aborted) {
    throw new CodexAppServerStartupError("aborted");
  }
  let timeoutError: Error | undefined;
  let timeoutCleanup: Promise<void> | undefined;
  try {
    return await raceWithTimeout(
      params.operation,
      params.timeoutMs,
      () => {
        timeoutError = new CodexAppServerStartupError("timed_out");
        timeoutCleanup = Promise.resolve(params.onTimeout?.()).then(
          () => undefined,
          () => undefined,
        );
        throw timeoutError;
      },
      {
        signal: params.signal,
        onAbort: () => {
          throw new CodexAppServerStartupError("aborted");
        },
      },
    );
  } catch (error) {
    if (timeoutError) {
      await timeoutCleanup;
      throw timeoutError;
    }
    throw error;
  }
}

export function resolveCodexStartupTimeoutMs(params: {
  timeoutMs?: number;
  requestTimeoutMs?: number;
  timeoutFloorMs?: number;
  config?: OpenClawConfig;
}): number {
  const timeoutFloorMs = resolveTimerTimeoutMs(
    params.timeoutFloorMs,
    CODEX_APP_SERVER_STARTUP_TIMEOUT_FLOOR_MS,
  );
  const turnTimeoutMs = resolveTimerTimeoutMs(params.timeoutMs, timeoutFloorMs);
  const requestBudgetMs =
    params.requestTimeoutMs === undefined
      ? turnTimeoutMs
      : resolveTimerTimeoutMs(
          params.requestTimeoutMs * CODEX_APP_SERVER_STARTUP_REQUEST_TIMEOUT_MULTIPLE,
          turnTimeoutMs,
        );
  const startupBudgetMs = resolveTimeoutMs(
    "plugin.codex.app-server.startup",
    requestBudgetMs,
    params.config,
  );
  return Math.max(
    timeoutFloorMs,
    params.timeoutMs === undefined ? startupBudgetMs : Math.min(turnTimeoutMs, startupBudgetMs),
  );
}
