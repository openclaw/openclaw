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
const months = new Map<string, number>();
for (const month of ["long", "short"] as const) {
  const format = new Intl.DateTimeFormat("en", { month, timeZone: "UTC" });
  for (let index = 0; index < 12; index++) {
    months.set(format.format(Date.UTC(2000, index, 1)).toLowerCase(), index + 1);
  }
}
const listMarker = /^[ \t]*(?:[-*+]|\d+[.)])\s+/u;

export function matchingImportEntries(lines: readonly string[], text: string) {
  const matches: string[] = [];
  for (const line of lines) {
    const entry = line.replace(listMarker, "").replace(/^\S+ — /u, "");
    for (const { segment } of segmenter.segment(entry)) {
      if (segment.trim() === text) {
        matches.push(line);
      }
    }
  }
  return matches;
}

const calendarDate =
  /(?<![\p{L}\d/-]|\d\.)\d{4}(?:-\d{2}(?:-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:\d{2}))?)?)?(?![\p{L}\d/-]|\.\d)/gu;

function groundedSentence(
  text: string,
  value: string,
  sentences: readonly string[],
  expiry?: string,
) {
  if (sentences.filter((sentence) => sentence === text).length !== 1) {
    return false;
  }
  const [match, second, extra] = text.matchAll(calendarDate);
  if (!match || extra) {
    return false;
  }
  if (expiry !== undefined) {
    return (
      (match[0] === value && second?.[0] === expiry) ||
      (match[0] === expiry && second?.[0] === value)
    );
  }
  if (second) {
    return false;
  }
  const [token] = match;
  if (token.length === 4) {
    const prefix = text.slice(0, match.index).trimEnd().toLowerCase();
    const parts = prefix.match(/[\p{L}\d]+/gu) ?? [];
    const last = parts.at(-1) ?? "";
    const previous = parts.at(-2) ?? "";
    if (
      (months.has(previous) && /^\d+\p{L}/u.test(last)) ||
      (months.has(last) && /^\d+\p{L}/u.test(previous))
    ) {
      return false;
    }
    const month = months.get(last) ?? (/^\d{1,2}$/u.test(last) ? months.get(previous) : undefined);
    if (month) {
      const day = months.has(last) ? previous : last;
      const period = token + "-" + String(month).padStart(2, "0");
      return value === (/^\d{1,2}$/u.test(day) ? period + "-" + day.padStart(2, "0") : period);
    }
  }
  return token === value;
}

const dateFields = ["occurred_at", "due_at", "valid_from", "expires_at"] as const;

export function memoryImportQuote(
  item: MemoryImportLearning["items"][number],
  lines: readonly string[],
) {
  const value =
    item.kind === "event" ? item.occurred_at : item.kind === "commitment" ? item.due_at : undefined;
  if (!value || !(validSourceDate(value) || isOccurrencePeriod(value))) {
    return undefined;
  }
  const quote = value + ": " + item.text;
  const index = lines.indexOf(quote);
  return index >= 0 && index === lines.lastIndexOf(quote) ? quote : undefined;
}

export function memoryImportDates(
  learning: MemoryImportLearning,
  entries: readonly string[] | undefined,
): RememberItem[] {
  const sentences = entries
    ?.map((line) => (/^[ \t]*#{1,6}\s/u.test(line) ? "" : line))
    .join("\n")
    .split(/\n(?:[ \t]*\n|(?=[ \t]*(?:[-*+]|\d+[.)])\s))/u)
    .flatMap((paragraph) =>
      Array.from(segmenter.segment(paragraph.replace(listMarker, "").replaceAll("\n", " ")), (s) =>
        s.segment.trim(),
      ),
    );
  return learning.items.map(({ occurred_at, due_at, valid_from, expires_at, ...rest }) => {
    const item: RememberItem = rest;
    const proposed = { occurred_at, due_at, valid_from, expires_at };
    const fields = dateFields.filter((key) => proposed[key] != null);
    if (!entries || !sentences || !fields.length) {
      return item;
    }
    const text = item.text.replace(listMarker, "").replace(/\r?\n/gu, " ");
    if (valid_from != null && expires_at != null) {
      if (
        valid_from.endsWith("Z") &&
        expires_at.endsWith("Z") &&
        validSourceDate(valid_from) &&
        validSourceDate(expires_at) &&
        Date.parse(valid_from) < Date.parse(expires_at) &&
        groundedSentence(text, valid_from, sentences, expires_at)
      ) {
        return { ...item, valid_from, expires_at };
      }
      return item;
    }
    if (fields.length !== 1) {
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
      Array.from(segmenter.segment(item.text)).length === 1 &&
      (entries.includes(value + " — " + item.text) ||
        entries.includes("- " + value + " — " + item.text));
    if (structured || groundedSentence(text, value, sentences)) {
      item[key] = value;
    }
    return item;
  });
}

export function unverifiedValidityWindow(
  proposal: MemoryImportLearning["items"][number],
  saved: RememberItem,
) {
  if (
    saved.valid_from ||
    saved.expires_at ||
    (proposal.kind !== "fact" && proposal.valid_from == null && proposal.expires_at == null)
  ) {
    return false;
  }
  return (
    (proposal.valid_from != null && proposal.expires_at != null) ||
    (proposal.text.match(calendarDate) ?? []).filter((value) => value.includes("T")).length >= 2
  );
}

export function hasUnresolvedImportDate(
  proposal: MemoryImportLearning["items"][number],
  saved: RememberItem,
) {
  return dateFields.some((key) => proposal[key] != null && saved[key] == null);
}
