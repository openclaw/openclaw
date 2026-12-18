const graphemeSegmenter = /* @__PURE__ */ new Intl.Segmenter(undefined, {
  granularity: "grapheme",
});

export function takeGraphemes(input: string, limit: number): string {
  if (input.length <= limit) {
    return input;
  }
  let result = "";
  let count = 0;
  for (const { segment } of graphemeSegmenter.segment(input)) {
    result += segment;
    count += 1;
    if (count >= limit) {
      break;
    }
  }
  return result;
}
