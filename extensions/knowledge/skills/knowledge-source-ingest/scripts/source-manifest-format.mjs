export const FORMAT = "knowledge-source-manifest-v1";
export const fraction = (value) =>
  (value.match(/\.(\d+)(?:Z|[+-]\d\d:\d\d)$/)?.[1] ?? "").replace(/0+$/, "");
export const instant = (value, name) => {
  if (
    typeof value !== "string" ||
    !/(?:Z|[+-]\d\d:\d\d)$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw new Error(name + " must be an RFC3339 timestamp with an explicit offset");
  }
  return new Date(value)
    .toISOString()
    .replace(/\.\d{3}Z$/, "." + fraction(value).padEnd(3, "0") + "Z");
};
export const compareInstants = (left, right) => {
  const milliseconds = Date.parse(left) - Date.parse(right);
  if (milliseconds) {
    return milliseconds;
  }
  const a = fraction(left),
    b = fraction(right);
  return a < b ? -1 : a > b ? 1 : 0;
};

export function snapshotHeader(provider, sourceKey, from, through, observed, completeness) {
  const start = instant(from, "coverage-start");
  const end = instant(through, "coverage-end");
  if (compareInstants(start, end) >= 0) {
    throw new Error("coverage-start must precede coverage-end");
  }
  if (!["complete", "partial", "unknown"].includes(completeness)) {
    throw new Error("completeness must be complete, partial, or unknown");
  }
  return {
    format: FORMAT,
    source: { provider, key: sourceKey },
    coverage: { start, end, completeness },
    observed_at: instant(observed, "observed-at"),
  };
}

export function* manifestLines(header, items) {
  yield JSON.stringify(header) + "\n";
  for (const row of items) {
    yield (
      JSON.stringify({
        kind: "item",
        id: row.id,
        sha256: row.sha256,
        ...(row.occurred_at ? { occurred_at: row.occurred_at } : {}),
      }) + "\n"
    );
  }
}
