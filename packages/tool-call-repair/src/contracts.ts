export type PlainTextToolCallParseOptions = {
  allowedToolNames?: Iterable<string>;
  maxPayloadBytes?: number;
};

export type PlainTextToolCallNameMatcher = {
  hasExactName(name: string): boolean;
  hasNamePrefix(prefix: string): boolean;
};

export type PlainTextToolCallProtectedRange = { end: number; start: number };

export type PlainTextToolCallProtectedRangeResolver = (
  text: string,
) => readonly PlainTextToolCallProtectedRange[];

export function isOffsetInProtectedRanges(
  offset: number,
  ranges: readonly PlainTextToolCallProtectedRange[],
): boolean {
  return ranges.some((range) => offset >= range.start && offset < range.end);
}
