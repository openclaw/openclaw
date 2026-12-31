export function chunkItems<T>(items: readonly T[], size: number): T[][] {
  const chunkSize = Number.isFinite(size) ? Math.floor(size) : size;
  if (!(chunkSize > 0)) {
    return [Array.from(items)];
  }
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    rows.push(items.slice(i, i + chunkSize));
  }
  return rows;
}
