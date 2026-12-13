export function parseMediaContentLength(raw: string | null): number | null {
  if (raw === null) {
    return null;
  }
  const trimmedValues = raw.split(",").map((value) => value.replace(/^[\t ]+|[\t ]+$/g, ""));
  const value = trimmedValues[0] ?? "";
  const size = Number(value);
  if (
    !/^\d+$/.test(value) ||
    trimmedValues.some((candidate) => candidate !== value) ||
    !Number.isSafeInteger(size)
  ) {
    throw new Error(`invalid content-length header: ${raw}`);
  }
  return size;
}
