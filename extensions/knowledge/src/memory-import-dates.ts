import { Check } from "typebox/value";
import { isOccurrencePeriod } from "./claim-occurrence.js";
import type { MemoryImportLearning } from "./memory-import-progress-contract.js";
import { RememberItem } from "./remember-contract.js";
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
const ordinalRules = new Intl.PluralRules("en", { type: "ordinal" });
const suffixes = new Map([
  ["one", "st"],
  ["two", "nd"],
  ["few", "rd"],
  ["other", "th"],
]);
const months = new Map<string, number>();
for (const month of ["long", "short"] as const) {
  const format = new Intl.DateTimeFormat("en", { month, timeZone: "UTC" });
  for (let index = 0; index < 12; index++) {
    months.set(format.format(Date.UTC(2000, index, 1)).toLowerCase(), index + 1);
  }
}
const listMarker = /^[ \t]*(?:[-*+]|\d+[.)])\s+/u;

function datedEntry(line: string) {
  const match = /^(?:- )?(\S+) — (.+)$/u.exec(line);
  if (!match) {
    return undefined;
  }
  const date = match[1]!;
  return validSourceDate(date) || isOccurrencePeriod(date) ? { date, text: match[2]! } : undefined;
}

export function matchingImportEntries(lines: readonly string[], text: string) {
  const matches: string[] = [];
  const sentence = importSentenceText(text);
  for (const line of lines) {
    const plain = importSentenceText(line);
    const entry = datedEntry(plain)?.text ?? plain;
    for (const { segment } of segmenter.segment(entry)) {
      if (segment.trim() === sentence) {
        matches.push(plain);
      }
    }
  }
  return matches;
}

const calendarDate =
  /(?<![\p{L}\d_./\\-])\d{4}(?:-\d{2}(?:-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:\d{2}))?)?)?(?![\p{L}\d_/\\-]|\.[\p{L}\d_])/gu;

function calendarValue(text: string, token: string, index: number) {
  if (token.length === 4) {
    const prefix = text
      .slice(0, index)
      .trimEnd()
      .toLowerCase()
      .replace(/(\p{L})\.(?=\s|,|$)/gu, "$1")
      .replace(/,$/u, "");
    const parts = prefix.match(/[\p{L}\d]+|[^\s]/gu) ?? [];
    const last = parts.at(-1) ?? "";
    const previous = parts.at(-2) ?? "";
    const month = months.get(last) ?? (/^\d/u.test(last) ? months.get(previous) : undefined);
    if (month) {
      let day = months.has(last) ? previous : last;
      if (/^\d/u.test(day) && !/^\d{1,2}$/u.test(day)) {
        const ordinal = /^(\d{1,2})(\p{L}+)$/u.exec(day);
        if (!ordinal || suffixes.get(ordinalRules.select(Number(ordinal[1]))) !== ordinal[2]) {
          return undefined;
        }
        day = ordinal[1]!;
      }
      const period = token + "-" + String(month).padStart(2, "0");
      return /^\d{1,2}$/u.test(day) ? period + "-" + day.padStart(2, "0") : period;
    }
  }
  return token;
}

function matchesDate(source: string | undefined, proposed: string) {
  return (
    source === proposed ||
    (source !== undefined &&
      source.includes("T") &&
      proposed.includes("T") &&
      validSourceDate(source) &&
      Date.parse(source) === Date.parse(proposed))
  );
}

const dateFields = ["occurred_at", "due_at", "valid_from", "expires_at"] as const;

export function importQuoteLabel(quote: string) {
  const plain = importSentenceText(quote);
  return datedEntry(plain)?.date ?? plain.split(": ", 1)[0]!;
}

export function memoryImportQuote(
  item: MemoryImportLearning["items"][number],
  lines: readonly string[],
) {
  const value =
    item.kind === "event" ? item.occurred_at : item.kind === "commitment" ? item.due_at : undefined;
  if (!value || !(validSourceDate(value) || isOccurrencePeriod(value))) {
    return undefined;
  }
  const text = importSentenceText(item.text);
  const wrapped = importSentenceSpans(lines).filter((span) => span.includes("\n"));
  const matches = [...lines, ...wrapped].filter((line) => {
    const plain = importSentenceText(line);
    const entry = datedEntry(plain);
    return entry
      ? entry.text === text && matchesDate(entry.date, value)
      : plain === value + ": " + text;
  });
  return matches.length === 1 ? matches[0] : undefined;
}

function importSentenceSpans(entries: readonly string[]) {
  return entries
    .map((line) => (/^[ \t]*#{1,6}\s/u.test(line) ? "" : line))
    .join("\n")
    .split(/\n(?:[ \t]*\n|(?=[ \t]*(?:[-*+]|\d+[.)])\s))/u)
    .flatMap((paragraph) => {
      const raw = paragraph.replace(listMarker, "");
      return Array.from(segmenter.segment(raw.replaceAll("\n", " ")), ({ index, segment }) =>
        raw.slice(index, index + segment.length).trim(),
      );
    });
}

export function memoryImportSentences(entries: readonly string[]) {
  return importSentenceSpans(entries).map(importSentenceText);
}

export function importSentenceText(text: string) {
  return text.replace(listMarker, "").trim().replace(/\s+/gu, " ");
}

export function memoryImportDates(
  learning: MemoryImportLearning,
  entries: readonly string[] | undefined,
): RememberItem[] {
  const sentences = entries && memoryImportSentences(entries);
  return learning.items.map(({ occurred_at, due_at, valid_from, expires_at, ...rest }) => {
    const item: RememberItem = rest;
    const proposed = { occurred_at, due_at, valid_from, expires_at };
    const fields = dateFields.filter((key) => proposed[key] != null);
    if (!entries || !sentences || !fields.length) {
      return item;
    }
    const text = importSentenceText(item.text);
    const validity = valid_from != null || expires_at != null;
    const cited = sentences.filter((sentence) => {
      if (sentence === text) {
        return true;
      }
      const start = sentence.indexOf(text);
      return (
        validity &&
        start >= 0 &&
        start === sentence.lastIndexOf(text) &&
        !Check(RememberItem.properties.text, sentence)
      );
    });
    const unique = cited.length === 1;
    const source = unique ? cited[0]! : text;
    const matches = Array.from(source.matchAll(calendarDate));
    const dates = matches.map((match) => calendarValue(source, match[0], match.index));
    if (validity) {
      if (!unique) {
        return item;
      }
      const offset = source.indexOf(text);
      if (
        source !== text &&
        matches.some(
          (match, i) =>
            match.index < offset ||
            match.index + match[0].length > offset + text.length ||
            calendarValue(text, match[0], match.index - offset) !== dates[i],
        )
      ) {
        return item;
      }
      const bounds = [valid_from, expires_at].filter((bound) => bound != null);
      const instants = new Set<number>();
      for (const date of dates) {
        if (date?.includes("T") && validSourceDate(date)) {
          instants.add(Date.parse(date));
        }
      }
      const last = matches.at(-1);
      const day = dates.at(-1);
      if (
        instants.size === 0 &&
        last &&
        day?.length === 10 &&
        validSourceDate(day) &&
        /^[.!?]?$/u.test(source.slice(last.index + last[0].length)) &&
        source.match(/\d+/gu)?.length === (last[0].length === 4 ? 2 : 3)
      ) {
        instants.add(Date.parse(day));
      }
      if (
        instants.size === bounds.length &&
        bounds.every(
          (bound) =>
            bound.endsWith("Z") && validSourceDate(bound) && instants.has(Date.parse(bound)),
        ) &&
        (valid_from == null ||
          expires_at == null ||
          Date.parse(valid_from) < Date.parse(expires_at))
      ) {
        if (valid_from) {
          item.valid_from = valid_from;
        }
        if (expires_at) {
          item.expires_at = expires_at;
        }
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
      !(validSourceDate(value) || (key === "occurred_at" && isOccurrencePeriod(value)))
    ) {
      return item;
    }
    const supportsEvent = (line: string) => {
      const entry = datedEntry(line);
      return entry !== undefined && entry.text === text && matchesDate(entry.date, value);
    };
    const structured =
      key === "occurred_at" &&
      item.kind === "event" &&
      Array.from(segmenter.segment(text)).length === 1 &&
      (entries.some(supportsEvent) || sentences.some(supportsEvent));
    if (
      dates.length === 0
        ? structured
        : (structured || unique) && dates.length === 1 && matchesDate(dates[0], value)
    ) {
      item[key] = value;
    }
    return item;
  });
}

export function unverifiedValidityWindow(
  proposal: MemoryImportLearning["items"][number],
  saved: RememberItem,
) {
  return (
    (proposal.valid_from != null && saved.valid_from == null) ||
    (proposal.expires_at != null && saved.expires_at == null)
  );
}

export function hasUnresolvedImportDate(
  proposal: MemoryImportLearning["items"][number],
  saved: RememberItem,
) {
  return dateFields.some((key) => proposal[key] != null && saved[key] == null);
}
