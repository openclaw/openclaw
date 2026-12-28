export function isValidSchemaMinReader(version: number, minReader: number): boolean {
  return (
    Number.isSafeInteger(version) &&
    Number.isSafeInteger(minReader) &&
    minReader >= (version === 0 ? 0 : 1) &&
    minReader <= version
  );
}
