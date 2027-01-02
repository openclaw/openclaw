export function parseKeywordQuery(query: string): string[] | undefined {
  const tokens = query.match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
  return tokens.length > 0 && tokens.length <= 64 ? tokens : undefined;
}
