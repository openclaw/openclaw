export const LOG_PREFIX = "openclaw";
export const LOG_SUFFIX = ".log";
export const ROLLING_LOG_FILE_RE = /^(openclaw(?:-[a-z0-9-]+)?)-(\d{4}-\d{2}-\d{2})\.log$/u;

export function canUseNodeFs(): boolean {
  try {
    return process.getBuiltinModule?.("fs") !== undefined;
  } catch {
    return false;
  }
}

export function formatLocalDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}
