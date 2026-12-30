export function longestBacktickRun(text: string): number {
  let longest = 0;
  for (const match of text.matchAll(/`+/g)) {
    longest = Math.max(longest, match[0].length);
  }
  return longest;
}

/** A Markdown code fence longer than any backtick run in `content`, so the block stays literal. */
export function markdownCodeFence(content: string): string {
  return "`".repeat(Math.max(3, longestBacktickRun(content) + 1));
}
