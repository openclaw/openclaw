import type { SensitiveSnapshotValues } from "./sensitive-field-values.js";

export type SnapshotUrlEntry = {
  text: string;
  url: string;
};

export function appendSnapshotUrls(
  snapshot: string,
  urls: readonly SnapshotUrlEntry[],
  sensitive: SensitiveSnapshotValues,
): string {
  if (urls.length === 0) {
    return snapshot;
  }
  const lines = urls.map(
    (entry, index) =>
      `${index + 1}. ${sensitive.redactLabel(entry.text, 120) || entry.url} -> ${entry.url}`,
  );
  return `${snapshot}\n\nLinks:\n${lines.join("\n")}`;
}
