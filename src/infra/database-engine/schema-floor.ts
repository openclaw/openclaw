/** A minimum reader is a safe integer from 1 (0 only at schema 0) up to its schema version. */
export function isValidSchemaMinReader(version: number, minReader: number): boolean {
  return (
    Number.isSafeInteger(version) &&
    Number.isSafeInteger(minReader) &&
    minReader >= (version === 0 ? 0 : 1) &&
    minReader <= version
  );
}
