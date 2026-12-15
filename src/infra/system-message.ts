export const SYSTEM_MARK = "⚙️";

export function hasSystemMark(text: string): boolean {
  return text.trim().startsWith(SYSTEM_MARK);
}

export function prefixSystemMessage(text: string): string {
  const normalized = text.trim();
  if (!normalized || normalized.startsWith(SYSTEM_MARK)) {
    return normalized;
  }
  return `${SYSTEM_MARK} ${normalized}`;
}
