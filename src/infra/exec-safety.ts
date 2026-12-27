const SHELL_METACHARS = /[;&|`$<>]/;
const CONTROL_CHARS = /[\r\n]/;
const QUOTE_CHARS = /["']/;
const BARE_NAME_PATTERN = /^[A-Za-z0-9._+-]+$/;

function isLikelyPath(value: string): boolean {
  return (
    value.startsWith(".") || value.startsWith("~") || value.includes("/") || value.includes("\\")
  );
}

export function isSafeExecutableValue(value: string | null | undefined): boolean {
  if (!value) {
    return false;
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.includes("\0") ||
    CONTROL_CHARS.test(trimmed) ||
    SHELL_METACHARS.test(trimmed) ||
    QUOTE_CHARS.test(trimmed)
  ) {
    return false;
  }

  if (isLikelyPath(trimmed)) {
    return true;
  }
  if (trimmed.startsWith("-")) {
    return false;
  }
  return BARE_NAME_PATTERN.test(trimmed);
}
