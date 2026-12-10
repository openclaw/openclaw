import {
  normalizeOptionalLowercaseString,
  readStringValue,
} from "@openclaw/normalization-core/string-coerce";
import {
  hasTerminalControlCharacter,
  type ProcessTerminalDiagnostic,
} from "./tool-error-summary.js";
import { readToolResultDetails } from "./tool-result-error.js";

const PROCESS_TERMINATION_REASONS = new Set([
  "manual-cancel",
  "overall-timeout",
  "no-output-timeout",
  "spawn-error",
  "signal",
  "exit",
]);

function readSafeProcessSessionId(value: unknown): string | undefined {
  const sessionId = readStringValue(value)?.trim();
  if (!sessionId || sessionId.length > 160 || hasTerminalControlCharacter(sessionId)) {
    return undefined;
  }
  return sessionId;
}

/** Projects only bounded, typed process termination facts into terminal diagnostics. */
export function buildProcessTerminalDiagnostic(
  toolName: string,
  args: Record<string, unknown>,
  result: unknown,
): ProcessTerminalDiagnostic | undefined {
  if (toolName !== "process") {
    return undefined;
  }
  const action = normalizeOptionalLowercaseString(args.action);
  if (action !== "poll" && action !== "log") {
    return undefined;
  }
  const details = readToolResultDetails(result);
  const sessionId = readSafeProcessSessionId(details?.sessionId);
  if (!sessionId) {
    return undefined;
  }

  const exitReason = normalizeOptionalLowercaseString(details?.exitReason);
  const hasCanonicalExitReason = PROCESS_TERMINATION_REASONS.has(exitReason ?? "");
  if (action === "log" && !hasCanonicalExitReason) {
    return undefined;
  }
  const timeoutKind =
    exitReason === "overall-timeout" || exitReason === "no-output-timeout" ? exitReason : undefined;
  let reason: ProcessTerminalDiagnostic["reason"] | undefined;
  if (details?.timedOut === true || timeoutKind) {
    reason = { kind: "timeout", ...(timeoutKind ? { timeoutKind } : {}) };
  } else if (
    (typeof details?.exitSignal === "string" &&
      details.exitSignal.trim().length > 0 &&
      details.exitSignal.trim().length <= 32) ||
    (typeof details?.exitSignal === "number" && Number.isFinite(details.exitSignal))
  ) {
    const signal =
      typeof details.exitSignal === "string" ? details.exitSignal.trim() : details.exitSignal;
    if (!hasTerminalControlCharacter(String(signal))) {
      reason = { kind: "signal", signal };
    }
  } else if (
    typeof details?.exitCode === "number" &&
    Number.isSafeInteger(details.exitCode) &&
    details.exitCode !== 0
  ) {
    reason = { kind: "exit", exitCode: details.exitCode };
  }
  if (!reason) {
    return undefined;
  }

  return {
    kind: "process",
    sessionId,
    reason,
  };
}
