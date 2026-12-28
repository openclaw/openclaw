import { ACPX_STALE_HANDLE, configureAcpErrorRedactor } from "@openclaw/acp-core";
import { AcpRuntimeError } from "@openclaw/acp-core/runtime/errors";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { redactToolPayloadText } from "../../logging/redact.js";
import { readRunFailureCause, type RunFailureCause } from "../../shared/run-failure-notice.js";

configureAcpErrorRedactor(redactToolPayloadText);

export * from "@openclaw/acp-core/runtime/errors";
export * from "@openclaw/acp-core/runtime/error-text";

export function hasRuntimeDetailCode(error: unknown, code: string): boolean {
  let current = error;
  for (let depth = 0; depth < 8 && isRecord(current); depth++) {
    if (current.detailCode === code) {
      return true;
    }
    current = current.cause;
  }
  return false;
}

const disconnectCause = Symbol.for("openclaw.acpDisconnectCause");

export function createAcpDisconnectError(
  message: string,
  source: Pick<RunFailureCause, "provider" | "model">,
) {
  const error = new AcpRuntimeError("ACP_TURN_FAILED", message, {
    detailCode: "AGENT_DISCONNECTED",
  });
  const cause: RunFailureCause = {
    provider: source.provider,
    ...(source.model ? { model: source.model } : {}),
    failoverReason: "timeout",
    providerRuntimeFailureKind: "connection",
  };
  return Object.defineProperty(error, disconnectCause, { value: cause });
}

export function readAcpDisconnectCause(error: unknown) {
  return error instanceof Error && disconnectCause in error
    ? readRunFailureCause(error[disconnectCause])
    : undefined;
}

export function isStaleRuntimeHandle(error: unknown) {
  return hasRuntimeDetailCode(error, ACPX_STALE_HANDLE);
}
