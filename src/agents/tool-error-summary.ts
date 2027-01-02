import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import type { EmbeddedRunFailureSignal } from "./embedded-agent-runner/result.types.js";

export type ProcessTerminalDiagnostic = {
  kind: "process";
  sessionId: string;
  reason:
    | { kind: "exit"; exitCode: number }
    | { kind: "signal"; signal: string | number }
    | {
        kind: "timeout";
        timeoutKind?: "overall-timeout" | "no-output-timeout";
      };
};

export type ToolErrorSummary = {
  toolName: string;
  dispatchedToolName?: string;
  executionStarted?: boolean;
  unknownTool?: true;
  meta?: string;
  errorCode?: string;
  error?: string;
  validationErrorSummary?: string;
  timedOut?: boolean;
  middlewareError?: boolean;
  mutatingAction?: boolean;
  terminalDiagnostic?:
    | ProcessTerminalDiagnostic
    | { kind: "timeout"; timeoutMs: number; partialResults?: number };
};

const EXEC_LIKE_TOOL_NAMES = new Set(["exec", "bash", "node_exec", "gateway_exec", "sandbox_exec"]);

export function isExecLikeToolName(toolName: string): boolean {
  return EXEC_LIKE_TOOL_NAMES.has(normalizeOptionalLowercaseString(toolName) ?? "");
}

export function isSuccessfulExecExit(
  status: unknown,
  result: {
    exitCode?: unknown;
    exitSignal?: unknown;
    exitReason?: unknown;
    finalizationFailed?: unknown;
    timedOut?: unknown;
  },
): boolean {
  return (
    status === "completed" &&
    result.exitCode === 0 &&
    result.exitSignal == null &&
    (result.exitReason === undefined || result.exitReason === "exit") &&
    result.timedOut !== true &&
    result.finalizationFailed !== true
  );
}

export function observeCronExecRecovery(
  work: {
    pendingCronExecDenial?: EmbeddedRunFailureSignal;
    trackCronExecExit?: (id: string) => { readonly succeeded: boolean } | undefined;
    cronExecRecoveryReceipts?: Set<{ readonly succeeded: boolean }>;
  },
  toolName: string,
  details: Record<string, unknown> | undefined,
): void {
  if (
    !details ||
    !work.pendingCronExecDenial ||
    normalizeOptionalLowercaseString(toolName) !==
      normalizeOptionalLowercaseString(work.pendingCronExecDenial.toolName)
  ) {
    return;
  }
  if (details.status === "running" && typeof details.sessionId === "string" && details.sessionId) {
    const receipt = work.trackCronExecExit?.(details.sessionId);
    if (receipt) {
      (work.cronExecRecoveryReceipts ??= new Set()).add(receipt);
    }
  } else if (isSuccessfulExecExit(details.status, details)) {
    work.pendingCronExecDenial = undefined;
    work.cronExecRecoveryReceipts = undefined;
  }
}

export function resolveCronExecDenial(
  failure?: ToolErrorSummary,
): EmbeddedRunFailureSignal | undefined {
  if (!failure || !isExecLikeToolName(failure.toolName)) {
    return undefined;
  }
  const code = normalizeOptionalString(failure.errorCode);
  if (code !== "SYSTEM_RUN_DENIED" && code !== "INVALID_REQUEST") {
    return undefined;
  }
  return {
    kind: "execution_denied",
    source: "tool",
    toolName: failure.toolName,
    code,
    message: normalizeOptionalString(failure.error) ?? code,
    fatalForCron: true,
  };
}

const MAX_ABORT_SUMMARY_LENGTH = 160;

export function hasTerminalControlCharacter(value: string): boolean {
  return /\p{Cc}/u.test(value);
}

export function readToolValidationErrorSummary(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const summary = value.trim();
  if (
    !summary ||
    summary.length > MAX_ABORT_SUMMARY_LENGTH ||
    hasTerminalControlCharacter(summary)
  ) {
    return undefined;
  }
  return summary;
}

export function createToolValidationErrorSummary(toolName: string): string | undefined {
  if (hasTerminalControlCharacter(toolName)) {
    return undefined;
  }
  const normalizedToolName = toolName.replace(/\s+/g, " ").trim();
  if (!normalizedToolName) {
    return undefined;
  }
  return readToolValidationErrorSummary(
    `${normalizedToolName} tool validation failed: invalid arguments`,
  );
}

export function summarizeToolValidationError(summary: ToolErrorSummary): string | undefined {
  return readToolValidationErrorSummary(summary.validationErrorSummary);
}
