import { redactSensitiveText } from "../logging/redact.js";

/** Keep report rows intact without changing a value before console redaction can match it. */
export function formatPluginDiagnosticReport(report: string): string {
  if (!/[\u2028\u2029]/u.test(report)) {
    return report;
  }
  return redactSensitiveText(report)
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}
