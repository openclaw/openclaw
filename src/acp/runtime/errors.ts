/** ACP runtime error exports wired to OpenClaw secret redaction. */
import { ACPX_STALE_HANDLE, configureAcpErrorRedactor } from "@openclaw/acp-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { redactToolPayloadText } from "../../logging/redact.js";

// Core must import ACP errors and error text only through this barrel so the
// canonical redactor is configured first. It merges operator patterns with the
// defaults so custom logging policy cannot disable provider-token coverage.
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

export const ACP_METADATA_PERSIST_FAILED = "ACP_METADATA_PERSIST_FAILED";

export function isStaleRuntimeHandle(error: unknown) {
  return hasRuntimeDetailCode(error, ACPX_STALE_HANDLE);
}

export function isAcpMetadataPersistError(error: unknown) {
  return hasRuntimeDetailCode(error, ACP_METADATA_PERSIST_FAILED);
}
