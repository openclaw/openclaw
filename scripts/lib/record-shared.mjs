/**
 * Return whether a value is a plain non-array object record.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Trim string values while converting non-strings to an empty string.
 * @param {unknown} value
 * @returns {string}
 */
export function trimString(value) {
  return typeof value === "string" ? value.trim() : "";
}

export function resolveTimeoutMs(key, fallbackMs) {
  if (!process.env.OPENCLAW_TIMEOUTS) {
    return fallbackMs;
  }
  try {
    const values = JSON.parse(process.env.OPENCLAW_TIMEOUTS);
    const value =
      values && typeof values === "object" && !Array.isArray(values) && Object.hasOwn(values, key)
        ? values[key]
        : undefined;
    return Number.isSafeInteger(value) && value > 0 && value <= 2_147_000_000 ? value : fallbackMs;
  } catch {
    return fallbackMs;
  }
}
