import { isOccurrencePeriod } from "./claim-occurrence.js";
import type { MemoryImportLearning } from "./memory-import-progress-contract.js";
import type { RememberItem } from "./remember-contract.js";
import { sameTemporalDate } from "./temporal-query.js";
import { validSourceDate } from "./temporal.js";

const fields = ["due_at", "valid_from", "expires_at", "occurred_at"] as const;
type DateField = (typeof fields)[number];

const months = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const ordinals = [
  "first second third fourth fifth sixth seventh eighth ninth tenth",
  "eleventh twelfth thirteenth fourteenth fifteenth sixteenth seventeenth eighteenth nineteenth twentieth",
  "twenty-first twenty-second twenty-third twenty-fourth twenty-fifth twenty-sixth twenty-seventh",
  "twenty-eighth twenty-ninth thirtieth thirty-first",
]
  .join(" ")
  .split(" ");
const calendar = new RegExp(
  String.raw`(?<![\w/-])(?:(?:(?:the )?(${ordinals.join("|")}) of |(\d{1,2})\s+)?` +
    String.raw`(${months.join("|")})(?:\s+(\d{1,2}))?,?\s+(\d{4})|` +
    String.raw`\d{4}(?:-\d{2}(?:-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:\d{2}))?)?)?)(?![\w/-])`,
  "giu",
);

function statedDates(text: string) {
  const dates: string[] = [];
  for (const match of text.matchAll(calendar)) {
    const [raw, ordinal, first, month, last, year] = match;
    if ((first || ordinal) && last) {
      continue;
    }
    const prefix = text.slice(0, match.index);
    const suffix = text.slice(match.index + raw.length);
    if (
      /\b(?:before|after|around|approximately|maybe|until|or|of)\s+$/iu.test(prefix) ||
      /^\s+or\b|^\s*\?/iu.test(suffix) ||
      /\b(?:not|never)\b[^.;!?\n]*$/iu.test(prefix)
    ) {
      continue;
    }
    if (!month) {
      if (raw.length === 4 && !/\b(?:in|during|year)\s+$/iu.test(prefix)) {
        continue;
      }
      dates.push(raw);
      continue;
    }
    const number = months.findIndex((name) => name.toLowerCase() === month.toLowerCase()) + 1;
    const day = ordinal ? String(ordinals.indexOf(ordinal.toLowerCase()) + 1) : (first ?? last);
    dates.push(
      `${year}-${String(number).padStart(2, "0")}` + (day ? "-" + day.padStart(2, "0") : ""),
    );
  }
  return dates;
}

function supported(field: DateField, value: string, stated: string[], kind: RememberItem["kind"]) {
  if (field === "occurred_at" && isOccurrencePeriod(value)) {
    return stated.includes(value);
  }
  if (field === "due_at" && kind !== "commitment") {
    return false;
  }
  if ((field === "valid_from" || field === "expires_at") && !value.endsWith("Z")) {
    return false;
  }
  return (
    validSourceDate(value) &&
    stated.some((date) => validSourceDate(date) && sameTemporalDate(value, date))
  );
}

function statementText(text: string) {
  return text
    .trim()
    .replace(/^[-*+]\s+/u, "")
    .replace(/[.!]$/u, "");
}

function citedStatement(excerpt: string, text: string) {
  const start = excerpt.indexOf(text);
  if (
    start >= 0 &&
    (start === 0 || /(?:[.!?]|\n)\s*(?:[-*+]\s+)?$/u.test(excerpt.slice(0, start))) &&
    /^(?:[.!](?:\s|$)|\n|$)/u.test(excerpt.slice(start + text.length))
  ) {
    return text;
  }
  const candidates = excerpt
    .split(/\n|(?<=[.!?])\s+/u)
    .map(statementText)
    .filter((statement) => {
      if (statement === text) {
        return true;
      }
      if (!statement.startsWith(text + " ")) {
        return false;
      }
      const suffix = statement.slice(text.length);
      const [date] = suffix.matchAll(calendar);
      return (
        date &&
        /^ (?:on|in|at|by) $/iu.test(suffix.slice(0, date.index)) &&
        date.index + date[0].length === suffix.length
      );
    });
  return candidates.length === 1 ? candidates[0] : undefined;
}

export function memoryImportDates(learning: MemoryImportLearning, verified: boolean) {
  let unresolved = false;
  const items = learning.items.map(({ occurred_at, due_at, valid_from, expires_at, ...claim }) => {
    const proposed = { occurred_at, due_at, valid_from, expires_at };
    const item: RememberItem = claim;
    if (fields.every((field) => proposed[field] == null)) {
      return item;
    }
    const statement = verified && citedStatement(learning.excerpt.trim(), statementText(item.text));
    const dates = statement ? statedDates(statement) : [];
    for (const field of fields) {
      const value = proposed[field];
      if (value == null) {
        continue;
      }
      if (
        supported(field, value, dates, item.kind) &&
        !(
          field === "occurred_at" &&
          item.due_at &&
          validSourceDate(value) &&
          sameTemporalDate(item.due_at, value)
        )
      ) {
        item[field] = value;
      } else {
        unresolved = true;
      }
    }
    return item;
  });
  return { items, unresolved };
}
