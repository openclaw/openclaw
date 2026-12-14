import { isScalar, parseDocument } from "yaml";

function readsBackAsString(value: string): boolean {
  try {
    const node = parseDocument(`value: ${value}`).get("value", true);
    return isScalar(node) && typeof node.value === "string" && node.value === value;
  } catch {
    return false;
  }
}

export function formatFrontmatterValue(value: string): string {
  if (value.length === 0) {
    return '""';
  }
  if (
    value.trim() !== value ||
    /^["']/.test(value) ||
    /[:#&*?|<>=!%@`,[\]{}\r\n]/.test(value) ||
    !readsBackAsString(value)
  ) {
    return JSON.stringify(value);
  }
  return value;
}
