import { isOccurrencePeriod } from "./claim-occurrence.js";
import type { MemoryImportLearning } from "./memory-import-progress-contract.js";
import type { RememberItem } from "./remember-contract.js";
import { validSourceDate } from "./temporal.js";

export type VerifiedLines = { start: boolean; end: boolean };

export function memoryImportEntries(excerpt: string, verified: VerifiedLines) {
  const lines = excerpt.split(/\r?\n/u);
  if (!verified.start) {
    lines.shift();
  }
  if (!verified.end) {
    lines.pop();
  }
  return lines;
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "sentence" });
const monthYear = new Intl.DateTimeFormat("en", {
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

function groundedSentence(text: string, value: string, entries: readonly string[]) {
  const sentences = entries.flatMap((line) =>
    Array.from(segmenter.segment(line), (s) => s.segment.trim()),
  );
  if (sentences.filter((sentence) => sentence === text).length !== 1) return false;
  const tokens =
    text.match(
      /(?<![\p{L}\d-])\d{4}(?:-\d{2}(?:-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:\d{2}))?)?)?(?![\p{L}\d-])/gu,
    ) ?? [];
  if (tokens.length !== 1) return false;
  if (tokens[0] === value) return true;
  return (
    value.length === 7 &&
    isOccurrencePeriod(value) &&
    text.includes(monthYear.format(new Date(value + "-01T00:00:00Z")))
  );
}

export function memoryImportDates(
  learning: MemoryImportLearning,
  entries: readonly string[] | undefined,
): RememberItem[] {
  return learning.items.map(({ occurred_at, due_at, valid_from, expires_at, ...rest }) => {
    const item: RememberItem = rest;
    if (!entries) return item;
    const proposed = { occurred_at, due_at, valid_from, expires_at };
    const fields = (["occurred_at", "due_at", "valid_from", "expires_at"] as const).filter(
      (key) => proposed[key] != null,
    );
    if (fields.length !== 1) return item;
    const key = fields[0]!;
    const value = proposed[key];
    if (
      !value ||
      (key === "due_at" && item.kind !== "commitment") ||
      ((key === "valid_from" || key === "expires_at") && !value.endsWith("Z")) ||
      !(validSourceDate(value) || (key === "occurred_at" && isOccurrencePeriod(value)))
    )
      return item;
    const structured =
      key === "occurred_at" &&
      item.kind === "event" &&
      (entries.includes(value + " — " + item.text) ||
        entries.includes("- " + value + " — " + item.text));
    if (structured || groundedSentence(item.text, value, entries)) item[key] = value;
    return item;
  });
}

export function hasUnresolvedImportDate(
  proposal: MemoryImportLearning["items"][number],
  saved: RememberItem,
) {
  return (["occurred_at", "due_at", "valid_from", "expires_at"] as const).some(
    (key) => proposal[key] != null && saved[key] == null,
  );
}
