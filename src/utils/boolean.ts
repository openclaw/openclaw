import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";

const DEFAULT_TRUTHY: readonly string[] = ["true", "1", "yes", "on"];
const DEFAULT_FALSY: readonly string[] = ["false", "0", "no", "off"];

export function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

export function parseBooleanValue(
  value: unknown,
  options: {
    truthy?: string[];
    falsy?: string[];
  } = {},
): boolean | undefined {
  const booleanValue = asBoolean(value);
  if (booleanValue !== undefined) {
    return booleanValue;
  }
  const normalized = normalizeOptionalLowercaseString(value);
  if (!normalized) {
    return undefined;
  }
  if ((options.truthy ?? DEFAULT_TRUTHY).includes(normalized)) {
    return true;
  }
  if ((options.falsy ?? DEFAULT_FALSY).includes(normalized)) {
    return false;
  }
  return undefined;
}
