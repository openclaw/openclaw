export function sanitizeForConsole(text: string | undefined): string | undefined {
  const trimmed = text?.trim();
  if (!trimmed) {
    return undefined;
  }
  const sanitized = trimmed
    .replace(/\p{Cc}/gu, (control) => ("\r\n\t".includes(control) ? " " : ""))
    .replace(/\s+/g, " ")
    .trim();
  const codePoints = Array.from(sanitized);
  if (codePoints.length <= 200) {
    return sanitized;
  }
  return `${codePoints.slice(0, 200).join("")}…`;
}
