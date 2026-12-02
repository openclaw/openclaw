import { writeCapturedConsoleReport } from "../logging/console.js";
import { redactSensitiveText } from "../logging/redact.js";
import { defaultRuntime } from "../runtime.js";

function escapeLineSeparators(text: string): string {
  return text.replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
}

/** Present human plugin load errors after the console has masked the original diagnostic. */
export function writePluginDiagnosticReport(report: string): void {
  if (!/[\u2028\u2029]/u.test(report)) {
    defaultRuntime.log(report);
  } else if (!writeCapturedConsoleReport(report, escapeLineSeparators)) {
    defaultRuntime.log(escapeLineSeparators(redactSensitiveText(report)));
  }
}
