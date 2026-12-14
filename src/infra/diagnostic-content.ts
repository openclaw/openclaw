import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { redactSensitiveText } from "../logging/redact.js";

const MAX_DIAGNOSTIC_CONTENT_CHARS = 128 * 1024;

export function truncateDiagnosticContent(value: string): string {
  return truncateUtf16Safe(redactSensitiveText(value), MAX_DIAGNOSTIC_CONTENT_CHARS);
}
