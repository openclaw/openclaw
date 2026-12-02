import { redactSensitiveText } from "../logging/redact.js";

/** Keep Unicode line breaks in a load error from splitting a human plugin report. */
export function formatPluginDiagnosticText(text: string): string {
  return /[\u2028\u2029]/u.test(text)
    ? redactSensitiveText(text).replace(/[\u2028\u2029]/gu, " ")
    : text;
}
