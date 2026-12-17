import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { theme } from "./theme.js";

const HEALTH_STATUS_COLORS = [
  ["failed", "error"],
  ["degraded", "warn"],
  ["ok", "success"],
  ["linked", "success"],
  ["configured", "success"],
  ["not linked", "warn"],
  ["not configured", "muted"],
  ["unknown", "warn"],
] as const;

export function styleHealthChannelLine(line: string, rich: boolean): string {
  if (!rich) {
    return line;
  }

  const colon = line.indexOf(":");
  if (colon === -1) {
    return line;
  }

  const detail = line.slice(colon + 1).trimStart();
  const normalized = normalizeLowercaseStringOrEmpty(detail.slice(0, "not configured".length));

  for (const [prefix, color] of HEALTH_STATUS_COLORS) {
    if (normalized.startsWith(prefix)) {
      return `${line.slice(0, colon + 1)} ${theme[color](detail.slice(0, prefix.length))}${detail.slice(prefix.length)}`;
    }
  }

  return line;
}
