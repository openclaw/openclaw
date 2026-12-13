import { formatErrorMessage as formatSharedErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { redactToolPayloadText } from "../../../../src/logging/redact.js";

export function formatErrorMessage(err: unknown): string {
  return formatSharedErrorMessage(err, { redact: redactToolPayloadText });
}
