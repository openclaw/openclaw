export const SQLITE_BYTE_PAGE_ROWS = 128;
export const SQLITE_BYTE_PAGE_BYTES = 8 * 1024 * 1024;

export function takeSqliteBytePage<T extends { bytes: number }>(
  candidates: Iterable<T>,
  oversized: () => Error,
  maxRowBytes = SQLITE_BYTE_PAGE_BYTES,
): { rows: T[]; deferred: boolean } {
  const rows: T[] = [];
  let remaining = SQLITE_BYTE_PAGE_BYTES;
  for (const row of candidates) {
    if (rows.length === 0 && row.bytes > maxRowBytes) {
      throw oversized();
    }
    if (row.bytes > maxRowBytes || row.bytes > remaining) {
      return { rows, deferred: true };
    }
    remaining -= row.bytes;
    rows.push(row);
  }
  return { rows, deferred: false };
}
