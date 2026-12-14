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

function dateRole(
  prefix: string,
  suffix: string,
  kind: RememberItem["kind"],
): DateField | undefined {
  if (/\b(?:valid (?:from|since)|effective(?: from| on)?|valid_from)[: ]*$/iu.test(prefix)) {
    return "valid_from";
  }
  if (/\b(?:valid (?:until|through)|expires?(?: at| on)?|expiry|expires_at)[: ]*$/iu.test(prefix)) {
    return "expires_at";
  }
  const label = /\b(?:due(?: on| at| by)?|deadline(?: is)?)[: ]*$/iu.exec(prefix);
  if (label) {
    // The task itself must be due. An embedded noun can have its own deadline.
    const subject = prefix.slice(0, label.index);
    const direct =
      !subject ||
      /^[\p{L}\p{N}_-]+ (?:is |are )?$/iu.test(subject) ||
      (/^(?:the|our|your|my|this|these) [\p{L}\p{N}_ -]+ (?:is|are) $/iu.test(subject) &&
        !/\b(?:and|but|that|which|who|whose|while|then|whereas|to)\b/iu.test(subject));
    return !suffix && direct ? "due_at" : undefined;
  }
  if (
    /\b(?:by|no later than) $/iu.test(prefix) ||
    (kind === "commitment" && / on $/iu.test(prefix))
  ) {
    const action = prefix
      .replace(/^(?:on \d{4}-\d{2}-\d{2},? )?(?:we|i) (?:agreed to|will|must) /iu, "")
      .replace(/ (?:by|no later than|on) $/iu, "");
    const direct = action
      .split(/ or /iu)
      .every((part) =>
        /^(?:submit|file|deliver|send|pay|return|complete|finish|request) (?:(?:the|a|an|your) )?[\p{L}\p{N}_-]+(?: and [\p{L}\p{N}_-]+ [\p{L}\p{N}_-]+)?$/iu.test(
          part,
        ),
      );
    return !suffix && direct ? "due_at" : undefined;
  }
  return "occurred_at";
}

function statedDates(text: string, kind: RememberItem["kind"]) {
  const dates = new Map<DateField, string | null>();
  let afterValidityStart: number | undefined;
  for (const match of text.matchAll(calendar)) {
    const [raw, ordinal, first, month, last, year] = match;
    if ((first || ordinal) && last) {
      continue;
    }
    const prefix = text.slice(0, match.index);
    const suffix = text.slice(match.index + raw.length);
    // A choice after a date can qualify the entire list, including its first date.
    if (/\bor\b/iu.test(suffix)) {
      return undefined;
    }
    if (
      /\b(?:before|after|around|approximately|of)\s+$/iu.test(prefix) ||
      /^\s*\?|\b(?:if|unless|whether)\b/iu.test(suffix) ||
      /\b(?:not|never|might|could|possibly|perhaps|maybe|if|unless|whether|may(?=\s+\p{L}))\b[^.;!?\n]*$/iu.test(
        prefix,
      )
    ) {
      continue;
    }
    if (
      raw.length === 4 &&
      !/\b(?:year|founded|established)[: ]+$/iu.test(prefix) &&
      !(prefix === "" && /^[: ,]+(?:was|is|marked|saw)\b/iu.test(suffix)) &&
      !(
        /\b(?:in|during|since)\s+$/iu.test(prefix) &&
        !/\bclock(?:ed|ing)? in\s+$/iu.test(prefix) &&
        /^(?:$|[,.;!?])/u.test(suffix)
      )
    ) {
      continue;
    }
    const closesValidity =
      afterValidityStart !== undefined &&
      /^\s+(?:until|through)\s+$/iu.test(prefix.slice(afterValidityStart));
    const role = closesValidity ? "expires_at" : dateRole(prefix, suffix, kind);
    afterValidityStart =
      role === "valid_from" && validSourceDate(raw) ? match.index + raw.length : undefined;
    if (!role) {
      continue;
    }
    let value = raw;
    if (month) {
      const number = months.findIndex((name) => name.toLowerCase() === month.toLowerCase()) + 1;
      const day = ordinal ? String(ordinals.indexOf(ordinal.toLowerCase()) + 1) : (first ?? last);
      value =
        `${year}-${String(number).padStart(2, "0")}` + (day ? "-" + day.padStart(2, "0") : "");
    }
    const previous = dates.get(role);
    dates.set(role, previous === undefined || previous === value ? value : null);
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
  return learning.items.map(({ occurred_at, due_at, valid_from, expires_at, ...claim }) => {
    const proposed = { occurred_at, due_at, valid_from, expires_at };
    const item: RememberItem = claim;
    if (fields.every((field) => proposed[field] == null)) {
      return item;
    }
    const statement = verified && citedStatement(learning.excerpt.trim(), statementText(item.text));
    const dates = statement ? statedDates(statement, item.kind) : undefined;
    for (const field of fields) {
      const value = proposed[field];
      const stated = dates?.get(field);
      if (value && stated && supported(field, value, item) && matchesDate(stated, value)) {
        item[field] = value;
      }
    }
    return item;
  });
}

export function hasUnresolvedImportDate(
  proposal: MemoryImportLearning["items"][number],
  saved: Pick<RememberItem, DateField>,
) {
  return fields.some((field) => proposal[field] != null && saved[field] == null);
}
