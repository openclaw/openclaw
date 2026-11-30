/** The heading and instruction can have intervening blank lines in a candidate pack. */
export function findQaMissionInstruction(text: string) {
  const lines = text.split(/\r?\n/u);
  const heading = lines.findIndex((line) => line.trim() === "QA mission:");
  if (heading < 0) {
    return undefined;
  }
  const offset = lines.slice(heading + 1).findIndex((line) => line.trim());
  return offset < 0
    ? undefined
    : { text: lines[heading + 1 + offset]!.trim(), heading, count: offset + 2 };
}
