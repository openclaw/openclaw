import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";

const MAX_SAFE_INTEGER_ABS_STR = String(Number.MAX_SAFE_INTEGER);
const JSON_STRING_OR_NUMBER_RE =
  /"(?:\\[\s\S]|[^"\\])*"?|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

export function quoteUnsafeIntegerLiterals(input: string): string {
  if (!/(?:^|\D)\d{16}/.test(input)) {
    return input;
  }
  return input.replace(JSON_STRING_OR_NUMBER_RE, (token, offset: number) => {
    if (
      token[0] === '"' ||
      /[.eE]/.test(token) ||
      /[.eE]/.test(input.charAt(offset + token.length))
    ) {
      return token;
    }
    const digits = token[0] === "-" ? token.slice(1) : token;
    return digits.length > MAX_SAFE_INTEGER_ABS_STR.length ||
      (digits.length === MAX_SAFE_INTEGER_ABS_STR.length && digits > MAX_SAFE_INTEGER_ABS_STR)
      ? `"${token}"`
      : token;
  });
}

export function parseJsonPreservingUnsafeIntegers(input: string): unknown {
  return JSON.parse(quoteUnsafeIntegerLiterals(input)) as unknown;
}

export function parseJsonObjectPreservingUnsafeIntegers(
  value: unknown,
): Record<string, unknown> | null {
  if (typeof value === "string") {
    try {
      return asNullableRecord(parseJsonPreservingUnsafeIntegers(value));
    } catch {
      return null;
    }
  }
  return asNullableRecord(value);
}
