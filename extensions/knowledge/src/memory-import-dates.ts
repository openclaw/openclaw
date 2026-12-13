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
  const dates: { value: string; deadline: boolean }[] = [];
  for (const match of text.matchAll(calendar)) {
    const [raw, ordinal, first, month, last, year] = match;
    if ((first || ordinal) && last) {
      continue;
    }
    const prefix = text.slice(0, match.index);
    const suffix = text.slice(match.index + raw.length);
    if (
      /\b(?:before|after|around|approximately|maybe|or|of)\s+$/iu.test(prefix) ||
      /^\s+or\b|^\s*\?/iu.test(suffix) ||
      /\b(?:not|never)\b[^.;!?\n]*$/iu.test(prefix)
    ) {
      continue;
    }
    const deadline = /\b(?:due(?: on| at| by)?|deadline(?: is)?|by|no later than)[: ]*$/iu.test(
      prefix,
    );
    if (!month) {
      dates.push({ value: raw, deadline });
      continue;
    }
    const number = months.findIndex((name) => name.toLowerCase() === month.toLowerCase()) + 1;
    const day = ordinal ? String(ordinals.indexOf(ordinal.toLowerCase()) + 1) : (first ?? last);
    dates.push({
      value: `${year}-${String(number).padStart(2, "0")}` + (day ? "-" + day.padStart(2, "0") : ""),
      deadline,
    });
  }
  return dates;
}

function matchesDate(stated: string, value: string) {
  return (
    stated === value ||
    (validSourceDate(value) && validSourceDate(stated) && sameTemporalDate(value, stated))
  );
}

function supported(field: DateField, value: string, item: RememberItem) {
  if (field === "occurred_at" && isOccurrencePeriod(value)) {
    return true;
  }
  if (field === "due_at" && item.kind !== "commitment") {
    return false;
  }
  if ((field === "valid_from" || field === "expires_at") && !value.endsWith("Z")) {
    return false;
  }
  return validSourceDate(value);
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
    const needsDeadlineEvidence =
      dates.length > 1 ||
      Boolean(statement && /[;\n]|\b(?:and|but|while|then|whereas)\b/iu.test(statement));
    for (const field of fields) {
      const value = proposed[field];
      if (value == null) {
        continue;
      }
      const match = supported(field, value, item)
        ? dates.findIndex((date) => {
            if (field === "due_at" && needsDeadlineEvidence && !date.deadline) {
              return false;
            }
            if (field !== "due_at" && date.deadline) {
              return false;
            }
            return matchesDate(date.value, value);
          })
        : -1;
      if (match >= 0) {
        dates.splice(match, 1);
        item[field] = value;
      } else {
        unresolved = true;
      }
    }
    return item;
  });
  return { items, unresolved };
}
