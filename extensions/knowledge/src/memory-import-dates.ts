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
  return new Set(lines);
}

export function memoryImportDates(
  learning: MemoryImportLearning,
  entries: ReadonlySet<string> | undefined,
): RememberItem[] {
  return learning.items.map(
    ({ occurred_at, due_at: _due, valid_from: _start, expires_at: _end, ...item }) =>
      item.kind === "event" &&
      occurred_at &&
      (isOccurrencePeriod(occurred_at) || validSourceDate(occurred_at)) &&
      (entries?.has(occurred_at + " — " + item.text) ||
        entries?.has("- " + occurred_at + " — " + item.text))
        ? { ...item, occurred_at }
        : item,
  );
}

export function hasUnresolvedImportDate(
  proposal: MemoryImportLearning["items"][number],
  saved: Pick<RememberItem, "occurred_at">,
) {
  return (
    (proposal.occurred_at != null && saved.occurred_at == null) ||
    proposal.due_at != null ||
    proposal.valid_from != null ||
    proposal.expires_at != null
  );
}
