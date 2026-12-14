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
const monthName = new Intl.DateTimeFormat("en", { month: "long", timeZone: "UTC" });
const months = Array.from({ length: 12 }, (_, i) => monthName.format(Date.UTC(2000, i, 1)));

function groundedSentence(text: string, value: string, sentences: readonly string[]) {
  if (sentences.filter((sentence) => sentence === text).length !== 1) {
    return false;
  }
  const [match, extra] = text.matchAll(
    /(?<![\p{L}\d-])\d{4}(?:-\d{2}(?:-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:\d{2}))?)?)?(?![\p{L}\d-])/gu,
  );
  if (!match || extra) {
    return false;
  }
  const [token] = match;
  if (token.length === 4) {
    const preceding = text.slice(0, match.index).trimEnd().split(/\s+/u).at(-1);
    const month = preceding ? months.indexOf(preceding) : -1;
    if (month >= 0) {
      return value === token + "-" + String(month + 1).padStart(2, "0");
    }
  }
  return token === value;
}

const dateFields = ["occurred_at", "due_at", "valid_from", "expires_at"] as const;

export function memoryImportDates(
  learning: MemoryImportLearning,
  entries: readonly string[] | undefined,
): RememberItem[] {
  const sentences = entries
    ?.join("\n")
    .split(/\n(?:[ \t]*\n|(?=[ \t]*(?:[-*+]|#{1,6}|\d+[.)])\s))/u)
    .flatMap((paragraph) =>
      Array.from(segmenter.segment(paragraph.replaceAll("\n", " ")), (s) => s.segment.trim()),
    );
  return learning.items.map(({ occurred_at, due_at, valid_from, expires_at, ...rest }) => {
    const item: RememberItem = rest;
    const proposed = { occurred_at, due_at, valid_from, expires_at };
    const fields = dateFields.filter((key) => proposed[key] != null);
    if (!entries || !sentences || fields.length !== 1) {
      return item;
    }
    const key = fields[0]!;
    const value = proposed[key];
    if (
      !value ||
      (key === "due_at" && item.kind !== "commitment") ||
      ((key === "valid_from" || key === "expires_at") && !value.endsWith("Z")) ||
      !(validSourceDate(value) || (key === "occurred_at" && isOccurrencePeriod(value)))
    ) {
      return item;
    }
    const structured =
      key === "occurred_at" &&
      item.kind === "event" &&
      (entries.includes(value + " — " + item.text) ||
        entries.includes("- " + value + " — " + item.text));
    if (structured || groundedSentence(item.text.replace(/\r?\n/gu, " "), value, sentences)) {
      item[key] = value;
    }
    return item;
  });
}

export function hasUnresolvedImportDate(
  proposal: MemoryImportLearning["items"][number],
  saved: RememberItem,
) {
  return dateFields.some((key) => proposal[key] != null && saved[key] == null);
}
