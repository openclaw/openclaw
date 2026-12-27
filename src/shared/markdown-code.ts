function longestBacktickRun(value: string): number {
  let longest = 0;
  let current = 0;
  for (const char of value) {
    if (char === "`") {
      current += 1;
      longest = Math.max(longest, current);
      continue;
    }
    current = 0;
  }
  return longest;
}

export function formatInlineCodeSpan(value: string): string {
  const delimiter = "`".repeat(longestBacktickRun(value) + 1);
  const padding =
    value.startsWith("`") ||
    value.endsWith("`") ||
    value.includes("\n") ||
    (value.startsWith(" ") && value.endsWith(" ") && /[^ ]/.test(value))
      ? " "
      : "";
  return `${delimiter}${padding}${value}${padding}${delimiter}`;
}

export function formatFencedCodeBlock(text: string, language?: string): string {
  const fence = "`".repeat(Math.max(3, longestBacktickRun(text) + 1));
  return `${fence}${language ?? ""}\n${text}\n${fence}`;
}
