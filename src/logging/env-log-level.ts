import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { writeConsoleDiagnosticWarning } from "./json-console-line.js";
import { ALLOWED_LOG_LEVELS, type LogLevel, tryParseLogLevel } from "./levels.js";
import { redactToolPayloadText } from "./redact.js";
import { loggingState } from "./state.js";

export function setEnvLogLevelOverride(level: LogLevel): void {
  process.env.OPENCLAW_LOG_LEVEL = level;
  loggingState.cachedSettings = null;
  loggingState.cachedConsoleSettings = null;
}

export function resolveEnvLogLevelOverride(): LogLevel | undefined {
  const trimmed = normalizeOptionalString(process.env.OPENCLAW_LOG_LEVEL) ?? "";
  if (!trimmed) {
    loggingState.invalidEnvLogLevelValue = null;
    return undefined;
  }
  const parsed = tryParseLogLevel(trimmed);
  if (parsed) {
    loggingState.invalidEnvLogLevelValue = null;
    return parsed;
  }
  if (loggingState.invalidEnvLogLevelValue !== trimmed) {
    loggingState.invalidEnvLogLevelValue = trimmed;
    const message = `[openclaw] Ignoring invalid OPENCLAW_LOG_LEVEL="${redactToolPayloadText(trimmed)}" (allowed: ${ALLOWED_LOG_LEVELS.join("|")}).`;
    writeConsoleDiagnosticWarning(message);
  }
  return undefined;
}
