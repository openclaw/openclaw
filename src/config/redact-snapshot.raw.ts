import { isDeepStrictEqual } from "node:util";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import JSON5 from "json5";

export function replaceSensitiveValuesInRaw(params: {
  raw: string;
  sensitiveValues: string[];
  redactedSentinel: string;
}): string {
  const values = uniqueStrings(params.sensitiveValues)
    .filter((value) => value !== "")
    .toSorted((a, b) => b.length - a.length);
  let result = params.raw;
  for (const value of values) {
    result = result.replaceAll(value, params.redactedSentinel);
  }
  return result;
}

export function shouldFallbackToStructuredRawRedaction(params: {
  redactedRaw: string;
  redactedConfig: unknown;
}): boolean {
  try {
    const parsed = JSON5.parse(params.redactedRaw);
    return !isDeepStrictEqual(parsed, params.redactedConfig);
  } catch {
    return true;
  }
}
