import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import { redactSensitiveText } from "openclaw/plugin-sdk/logging-core";
import { classifyTransientNetworkErrorCode } from "openclaw/plugin-sdk/retry-runtime";

export class ReefRelayUnavailableError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "ReefRelayUnavailableError";
  }
}

export function formatReefReconcileError(error: unknown): string {
  const message = String(error);
  if (error instanceof ReefRelayUnavailableError) {
    try {
      const fetchError = error.cause;
      if (fetchError instanceof TypeError) {
        const code = extractErrorCode(fetchError.cause)?.trim().toUpperCase();
        if (classifyTransientNetworkErrorCode(code)) {
          return `${message} (${code})`;
        }
      }
    } catch {
      // An unreadable fetch cause must not interrupt reconciliation.
    }
  }
  return message;
}

export function redactReefRelayErrorMessage(message: string, secrets: readonly string[]): string {
  let redacted = message;
  for (const secret of secrets) {
    if (secret.length > 0) {
      redacted = redacted.replaceAll(secret, "<redacted>");
    }
  }
  return redactSensitiveText(redacted, { mode: "tools" });
}
