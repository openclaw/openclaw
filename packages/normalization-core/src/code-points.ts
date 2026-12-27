export function truncateCodePoints(text: string, maxCodePoints: number): string {
  const limit = Math.max(0, Math.trunc(maxCodePoints) || 0);
  if (text.length <= limit) {
    return text;
  }
  const prefix: string[] = [];
  for (const codePoint of text) {
    if (prefix.length >= limit) {
      break;
    }
    prefix.push(codePoint);
  }
  return prefix.join("");
}
