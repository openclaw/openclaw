export function computeNextMappedBlockStarts(tokens: readonly { map?: [number, number] | null }[]) {
  const nextStarts: Array<number | undefined> = [];
  let nextStart: number | undefined;
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    nextStarts[index] = nextStart;
    const currentStart = tokens[index]?.map?.[0];
    if (currentStart !== undefined) {
      nextStart = currentStart;
    }
  }
  return nextStarts;
}

export function sourceBlockNewlineCount(
  preserveSourceBlockSpacing: boolean,
  nextBlockStart: number | undefined,
  blockLineEnd: number | undefined,
): number | undefined {
  if (!preserveSourceBlockSpacing || blockLineEnd === undefined) {
    return undefined;
  }
  return nextBlockStart === undefined ? 0 : Math.max(1, nextBlockStart - blockLineEnd + 1);
}

export function markdownSourceColumn(text: string): number {
  let column = 0;
  for (const character of text) {
    column += character === "\t" ? 4 - (column % 4) : 1;
  }
  return column;
}
