export function decodeSqliteValue(value: unknown): null | string | number | bigint | Buffer {
  if (value === null || typeof value === "string" || typeof value === "number") {
    return value;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Git backup row contains an invalid encoded value.");
  }
  // SAFETY: The non-array object is inspected only for unknown fields; each encoded tag is validated below.
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length === 1 && typeof record.$int === "string") {
    return BigInt(record.$int);
  }
  if (
    Object.keys(record).length === 1 &&
    typeof record.$hex === "string" &&
    /^(?:[a-f0-9]{2})*$/u.test(record.$hex)
  ) {
    return Buffer.from(record.$hex, "hex");
  }
  throw new Error("Git backup row contains an invalid encoded object.");
}
