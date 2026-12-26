import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";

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
  approvalDeliveryUnconfirmed?: true;
  approvalDeliveryUnreported?: true;
  terminalDiagnostic?:
    | ProcessTerminalDiagnostic
    | { kind: "timeout"; timeoutMs: number; partialResults?: number };
};

export const UNCONFIRMED_APPROVAL_DELIVERY = {
  toolName: "exec",
  executionStarted: false,
  mutatingAction: false,
  errorCode: "approval_delivery_unconfirmed",
  error: "Approval message delivery is unconfirmed. The message may still arrive.",
} as const satisfies ToolErrorSummary;

const EXEC_LIKE_TOOL_NAMES = new Set(["exec", "bash", "node_exec", "gateway_exec", "sandbox_exec"]);

export function isExecLikeToolName(toolName: string): boolean {
  return EXEC_LIKE_TOOL_NAMES.has(normalizeOptionalLowercaseString(toolName) ?? "");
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
