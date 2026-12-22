const LINK =
  /\[[^[\]]*\]\([^)[\s]*\)|<[a-z][\w+.-]{0,63}:[^<>\s]*>|\b[a-z][\w+.-]{0,63}:\/\/\S+|\bwww\.\S+/giu;

export function isThinTitleOpening(message: string): boolean {
  const source = message.trim();
  if (!source || source.startsWith("/")) {
    return false;
  }
  const text = source.replace(LINK, "");
  if (text !== source) {
    return !text.trim();
  }
  let words = 0;
  for (const segment of new Intl.Segmenter(undefined, { granularity: "word" }).segment(source)) {
    if (segment.isWordLike && ++words === 4) {
      return false;
    }
  }
  return true;
}
