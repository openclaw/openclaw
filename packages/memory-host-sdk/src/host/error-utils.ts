import { formatErrorMessage as formatSharedErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { redactToolPayloadText } from "../../../../src/logging/redact.js";

/** Format memory-host errors through the canonical formatter and redaction policy. */
export function formatErrorMessage(err: unknown): string {
  return formatSharedErrorMessage(err, { redact: redactToolPayloadText });
}
