import { normalizeHostname, toAsciiPunycodeHost } from "./hostname";

function normalizePolicyHostname(entry: string): string {
  const trimmed = entry.trim().toLowerCase();
  if (!trimmed || /^[0-9.]+$/.test(trimmed)) return trimmed; // IP literal
  try {
    return toAsciiPunycodeHost(trimmed);
  } catch {
    return trimmed;
  }
}
