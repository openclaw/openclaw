import { formatCompactTokenCount } from "@openclaw/normalization-core";
import { truncateToVisibleWidth, visibleWidth } from "../../../packages/terminal-core/src/ansi.js";
import { sanitizeTerminalText } from "../../../packages/terminal-core/src/safe-text.js";
import { isRich as isRichTerminal } from "../../../packages/terminal-core/src/theme.js";
import { groupPluginRecords as groupRecords } from "../../plugins/record-groups.js";

const TRUNCATED_SUFFIX = "...";

export const formatTokenK = (value?: number | null) => {
  if (!value || !Number.isFinite(value)) {
    return "-";
  }
  return formatCompactTokenCount(value, { thousandsPrecision: 0 });
};

export const isRich = (opts?: { json?: boolean; plain?: boolean }) =>
  isRichTerminal() && !opts?.json && !opts?.plain;

export const padTerminalCell = (value: string, size: number) => {
  const remaining = size - visibleWidth(value);
  return remaining > 0 ? `${value}${" ".repeat(remaining)}` : value;
};

export const truncate = (value: string, max: number) => {
  const sanitized = sanitizeTerminalText(value);
  if (visibleWidth(sanitized) <= max) {
    return sanitized;
  }
  if (max <= TRUNCATED_SUFFIX.length) {
    return truncateToVisibleWidth(sanitized, max);
  }
  return `${truncateToVisibleWidth(sanitized, max - TRUNCATED_SUFFIX.length)}${TRUNCATED_SUFFIX}`;
};

export function groupByProvider<T extends { provider: string }>(
  entries: readonly T[],
): Map<string, T[]> {
  return groupRecords(entries, (entry) => entry.provider);
}
