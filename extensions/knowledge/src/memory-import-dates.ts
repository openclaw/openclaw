import { isOccurrencePeriod } from "./claim-occurrence.js";
import type { MemoryImportLearning } from "./memory-import-progress-contract.js";
import type { RememberItem } from "./remember-contract.js";
import { sameTemporalDate } from "./temporal-query.js";
import { validSourceDate } from "./temporal.js";

const fields = ["occurred_at", "due_at", "valid_from", "expires_at"] as const;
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

function dateRole(prefix: string): DateField | undefined {
  if (/\b(?:by|due(?: on| at| in)?|deadline(?: is)?|no later than)[: ]*$/iu.test(prefix)) {
    return "due_at";
  }
  if (/\b(?:valid from|effective from|effective)[: ]*$/iu.test(prefix)) {
    return "valid_from";
  }
  if (/\b(?:expires(?: at| on)?|valid until)[: ]*$/iu.test(prefix)) {
    return "expires_at";
  }
  if (!prefix || /\b(?:on|in|at|during|in the year)\s+$/iu.test(prefix)) {
    return "occurred_at";
  }
  return undefined;
}

function statedDates(text: string) {
  if (/\b(?:not|never|or|maybe|approximately|earliest|latest)\b|[?;]/iu.test(text)) {
    return undefined;
  }
  const dates = new Map<DateField, string>();
  for (const match of text.matchAll(calendar)) {
    const [raw, ordinal, first, month, last, year] = match;
    const prefix = text.slice(0, match.index);
    const field = dateRole(prefix);
    if (!field || dates.has(field) || ((first || ordinal) && last)) {
      return undefined;
    }
    let value = raw;
    if (month) {
      const number = months.findIndex((name) => name.toLowerCase() === month.toLowerCase()) + 1;
      const day = ordinal ? String(ordinals.indexOf(ordinal.toLowerCase()) + 1) : (first ?? last);
      value =
        `${year}-${String(number).padStart(2, "0")}` + (day ? "-" + day.padStart(2, "0") : "");
    }
    if (value.length === 4 && !/\b(?:in|during|year)\s+$/iu.test(prefix)) {
      return undefined;
    }
    if (field === "occurred_at" && /\b(?:and|but|while|whereas|before|after)\b/iu.test(prefix)) {
      return undefined;
    }
    dates.set(field, value);
  }
  return dates;
}

function supported(
  field: DateField,
  value: string,
  stated: string | undefined,
  kind: RememberItem["kind"],
) {
  if (!stated) {
    return false;
  }
  if (field === "occurred_at" && isOccurrencePeriod(value)) {
    return stated === value;
  }
  if (field === "due_at" && kind !== "commitment") {
    return false;
  }
  if ((field === "valid_from" || field === "expires_at") && !value.endsWith("Z")) {
    return false;
  }
  return validSourceDate(value) && validSourceDate(stated) && sameTemporalDate(value, stated);
}

function statementText(text: string) {
  return text
    .trim()
    .replace(/^[-*+]\s+/u, "")
    .replace(/[.!]$/u, "");
}

function citedStatement(statements: string[], text: string) {
  if (statements.includes(text)) {
    return text;
  }
  const candidates = statements.filter((statement) => {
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
  const statements = verified ? learning.excerpt.split(/\n|(?<=[.!?])\s+/u).map(statementText) : [];
  let unresolved = false;
  const items = learning.items.map(({ occurred_at, due_at, valid_from, expires_at, ...claim }) => {
    const proposed = { occurred_at, due_at, valid_from, expires_at };
    const item: RememberItem = claim;
    if (fields.every((field) => proposed[field] == null)) {
      return item;
    }
    const statement = citedStatement(statements, statementText(item.text));
    const dates = statement ? statedDates(statement) : undefined;
    for (const field of fields) {
      const value = proposed[field];
      if (value == null) {
        continue;
      }
      if (supported(field, value, dates?.get(field), item.kind)) {
        item[field] = value;
      } else {
        unresolved = true;
      }
    }
    return item;
  });
  return { items, unresolved };
}
