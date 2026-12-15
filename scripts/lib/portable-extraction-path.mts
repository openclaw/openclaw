export function portableExtractionPathKey(value: string): string {
  return value
    .normalize("NFC")
    .replace(/[|<>?:]/gu, (char) => String.fromCodePoint(0xf000 + char.codePointAt(0)!))
    .toLowerCase();
}
