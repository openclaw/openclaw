import { MEMORY_IMPORT_PATH_PATTERN } from "openclaw/plugin-sdk/memory-host-markdown";
import { escapeRegExp } from "openclaw/plugin-sdk/text-utility-runtime";
import { ArrayOptions, ObjectOptions, Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { isOccurrencePeriod } from "./claim-occurrence.js";
import { RememberInput } from "./remember-contract.js";
import { sameTemporalDate } from "./temporal-query.js";
import { validSourceDate } from "./temporal.js";

const MemoryImportPath = Type.String({ pattern: MEMORY_IMPORT_PATH_PATTERN });
const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
export const MEMORY_IMPORT_CHECK_LIMIT = 100;
const cursor = Type.String();
const rememberItems = RememberInput.properties.items;
const occurrenceRoleHint =
  "When the event happened or the commitment was made. A deadline uses due_at.";
const claim = Type.Object(
  {
    ...rememberItems.items.properties,
    occurred_at: Type.Optional(Type.String({ description: occurrenceRoleHint })),
    due_at: Type.Optional(
      Type.String({
        description: "When a commitment must be fulfilled, even if its deadline has passed.",
      }),
    ),
    valid_from: Type.Optional(Type.String()),
    expires_at: Type.Optional(Type.String()),
    date_clause: Type.Optional(
      Type.String({
        minLength: 1,
        description:
          "Quote the single event being dated, its date and any deadline or validity wording from the excerpt.",
      }),
    ),
  },
  ObjectOptions(rememberItems.items),
);
const items = Type.Array(claim, ArrayOptions(rememberItems));
const learning = Type.Object(
  { excerpt: RememberInput.properties.excerpt, items },
  { additionalProperties: false },
);
const reviewed = Type.Object(
  { noDurableFacts: Type.String({ minLength: 1, maxLength: 500 }) },
  { additionalProperties: false },
);
const file = Type.Object(
  { path: MemoryImportPath, sha256: Type.Optional(hash) },
  { additionalProperties: false },
);
const lanceDbRecovery = Type.Union([
  Type.Literal("migration-required"),
  Type.Literal("plugin-required"),
]);
export const LanceDbImportRecovery = Type.Object({ lanceDbStatus: lanceDbRecovery });
export const LanceDbImportPage = Type.Object({
  entries: Type.Array(
    Type.Object({
      id: cursor,
      text: Type.String({ minLength: 1 }),
      createdAt: Type.Number(),
      category: Type.String(),
    }),
  ),
  nextCursor: Type.Optional(cursor),
});

const fileList = Type.Optional(Type.Array(file, { maxItems: MEMORY_IMPORT_CHECK_LIMIT }));
export const MemoryImportProgressInput = Type.Union([
  Type.Object(
    {
      operation: Type.Literal("check"),
      files: fileList,
      cursor: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      operation: Type.Literal("complete"),
      file: Type.Object({ path: MemoryImportPath, sha256: hash }, { additionalProperties: false }),
      readReceipt: Type.Optional(Type.String()),
      result: Type.Optional(Type.Union([learning, reviewed])),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      operation: Type.Literal("save"),
      file: Type.Object(
        { path: MemoryImportPath, sha256: Type.Optional(hash) },
        { additionalProperties: false },
      ),
      result: learning,
    },
    { additionalProperties: false },
  ),
]);
const unusedImportField = Type.Optional(Type.Null());
export type MemoryImportClaim = Static<typeof claim>;
const monthWords = [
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
const monthName = monthWords
  .map((word) => (word.length === 3 ? word : word.slice(0, 3) + "(?:" + word.slice(3) + ")?"))
  .join("|");
const datePattern = (worded?: string) =>
  String.raw`(?<![\p{L}\p{N}_-])(?:(?<qualifier>in the year|the year|year|as of|on|in|at|during|since|before|after|until|from|by)\s+)?` +
  "(?:" +
  (worded ? String.raw`(?:the\s+)?(?<worded>${worded})|` : "") +
  String.raw`(?<iso>\d{4}-\d{2}(?:-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?)?)|` +
  String.raw`(?:(?<dayFirst>\d{1,2})(?:st|nd|rd|th)?\s+(?<monthLast>${monthName})\.?|(?<monthFirst>${monthName})\.?(?:\s+(?<dayLast>\d{1,2})(?:st|nd|rd|th)?,?)?)\s+(?<calendarYear>\d{4})|(?<year>\d{4}))(?![\p{L}\p{N}_-])`;

const dateFields = ["occurred_at", "due_at", "valid_from", "expires_at"] as const;
type ClaimDateField = (typeof dateFields)[number];
const dateRoles = {
  due_at: /\b(?:by|(?:due(?:[ _]date)?|deadline)(?:\s+is)?(?:\s+(?:on|at|by|in))?)[\s:=]*$/iu,
  valid_from:
    /\b(?:valid[ _]from|effective(?:\s+(?:from|on|as of))?|takes effect(?:\s+(?:from|on))?)[\s:=]*$/iu,
  expires_at:
    /\b(?:expires?(?:[ _](?:at|on))?|expiry(?:[ _]date)?|expiration(?:[ _]date)?|valid (?:until|through))[\s:=]*$/iu,
};

function isLessPreciseDate(coarser: string, finer: string) {
  return (
    coarser.length <= 10 && finer.startsWith(coarser) && /^[-T]/.test(finer.slice(coarser.length))
  );
}

type DateMention = {
  value: string;
  relation: string | undefined;
  role: keyof typeof dateRoles | undefined;
  start: number;
  end: number;
};

type CalendarWords = { day: string; alternatives: string };

const calendarReference = { instant: new Date(0), timezone: 0 };

async function calendarReaders() {
  const { ar, de, en, es, fi, fr, id, it, ja, nl, pt, ru, sv, uk, vi, zh } =
    await import("chrono-node");
  return [en, ar, de, es, fi, fr, id, it, ja, nl, pt, ru, sv, uk, vi, zh];
}

async function unanchoredClockTimes(excerpt: string) {
  const times = new Set<string>();
  for (const reader of await calendarReaders()) {
    for (const { start, text } of reader.casual.parse(excerpt, calendarReference)) {
      if (
        start.isCertain("hour") &&
        !start.isCertain("day") &&
        !start.isCertain("month") &&
        !start.isCertain("year") &&
        /[\p{L}:]/u.test(text)
      ) {
        times.add(text.trim());
      }
    }
  }
  return [...times];
}

async function readWordedCalendarDays(quote: string): Promise<CalendarWords | undefined> {
  const spellings = new Set<string>();
  let day: string | undefined;
  for (const reader of await calendarReaders()) {
    for (const match of reader.strict.parse(quote, calendarReference)) {
      const { start, text } = match;
      if (
        match.end ||
        !start.isCertain("year") ||
        !start.isCertain("month") ||
        !start.isCertain("day") ||
        !text.includes(String(start.get("year"))) ||
        !/\p{L}/u.test(text) ||
        /\d[^\p{L}\d]+\d+[^\p{L}\d]+\d/u.test(text)
      ) {
        continue;
      }
      const value = [
        start.get("year"),
        String(start.get("month")).padStart(2, "0"),
        String(start.get("day")).padStart(2, "0"),
      ].join("-");
      if (validSourceDate(value)) {
        if (day && day !== value) {
          return undefined;
        }
        day = value;
        spellings.add(text);
      }
    }
  }
  if (!day) {
    return undefined;
  }
  const names = [...spellings]
    .toSorted((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|");
  return { day, alternatives: names };
}

type PhraseTagger = typeof import("compromise/two").default;

export async function workspaceImportClaimDates(claims: MemoryImportClaim[], excerpt: string) {
  const calendars = new Map<string, Promise<CalendarWords | undefined>>();
  let clockTimes: Promise<string[]> | undefined;
  return await Promise.all(
    claims.map(async (proposal) => {
      const quote =
        proposal.date_clause ?? (excerpt.includes(proposal.text) ? proposal.text : excerpt);
      const tag =
        proposal.date_clause !== undefined ||
        dateFields.some((field) => proposal[field] !== undefined) ||
        dateMentions(proposal.text).length > 0
          ? (await import("compromise/two")).default
          : undefined;
      const initial = importClaimDates(proposal, excerpt, undefined, tag);
      if (
        !initial.unresolvedDate &&
        !initial.needsClause &&
        !dateFields.some((field) => initial.item[field] !== undefined)
      ) {
        if (!dateMentions(quote).length) {
          clockTimes ??= unanchoredClockTimes(excerpt);
          if (!(await clockTimes).some((time) => quote.includes(time))) {
            return initial;
          }
        }
        return { ...initial, unresolvedDate: true, clause: quote };
      }
      if (
        !initial.unresolvedDate ||
        !excerpt.includes(quote) ||
        !dateFields.some((field) => {
          const value = proposal[field];
          return (
            validClaimDate(field, value, proposal.kind) &&
            value.length === 10 &&
            quote.includes(value.slice(0, 4))
          );
        })
      ) {
        return initial;
      }
      const pending = calendars.get(quote) ?? readWordedCalendarDays(quote);
      calendars.set(quote, pending);
      const calendar = await pending;
      return calendar ? importClaimDates(proposal, excerpt, calendar, tag) : initial;
    }),
  );
}

function dateMentions(text: string, calendar?: CalendarWords): DateMention[] {
  const dates: DateMention[] = [];
  for (const match of text.matchAll(new RegExp(datePattern(calendar?.alternatives), "giu"))) {
    const g = match.groups!;
    const qualifier = g.qualifier?.toLowerCase();
    const preceding = text.slice(0, match.index);
    if (
      qualifier === "after" ||
      qualifier === "before" ||
      /(?:\b(?:not|never)|n['’]t)\s*$/iu.test(preceding)
    ) {
      continue;
    }
    const prefix = preceding + (g.qualifier ?? "");
    const role = (["due_at", "valid_from", "expires_at"] as const).find((key) =>
      dateRoles[key].test(prefix),
    );
    let value = g.worded ? calendar?.day : g.iso;
    const name = (g.monthFirst ?? g.monthLast)?.toLowerCase();
    if (g.calendarYear && name) {
      const month = monthWords.findIndex((word) => word.toLowerCase().startsWith(name)) + 1;
      const day = g.dayFirst ?? g.dayLast;
      value =
        g.calendarYear +
        "-" +
        String(month).padStart(2, "0") +
        (day ? "-" + day.padStart(2, "0") : "");
    } else if (!value && g.qualifier && qualifier !== "on" && qualifier !== "at") {
      value = g.year;
    }
    if (value && (isOccurrencePeriod(value) || validSourceDate(value))) {
      const start = role ? dateRoles[role].exec(prefix)!.index : match.index;
      const relation =
        role ??
        (qualifier && /^(?:as of|since|until|from|by)$/u.test(qualifier) ? qualifier : undefined);
      dates.push({ value, relation, role, start, end: match.index + match[0].length });
    }
  }
  return dates;
}

function words(text: string) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s,.;:!?|]+/gu, " ")
    .trim();
}

function eventText(text: string, dates: DateMention[], start = 0, end = text.length) {
  let offset = start;
  const parts: string[] = [];
  for (const date of dates) {
    if (date.start >= offset && date.end <= end) {
      parts.push(text.slice(offset, date.start));
      offset = date.end;
    }
  }
  return [...parts, text.slice(offset, end)].join(" ");
}

function eventWords(text: string, dates: DateMention[], start = 0, end = text.length) {
  return words(eventText(text, dates, start, end));
}

function supportsValue(source: string, value: string) {
  return (
    source === value ||
    isLessPreciseDate(value, source) ||
    (source.length > 10 && value.length > 10 && sameTemporalDate(source, value))
  );
}

function compatibleSummaryDate(stated: string, selected: string) {
  return supportsValue(stated, selected) || isLessPreciseDate(stated, selected);
}

function validClaimDate(field: ClaimDateField, value: unknown, kind: unknown): value is string {
  return (
    typeof value === "string" &&
    Check(rememberItems.items.properties[field], value) &&
    (field !== "due_at" || kind === "commitment") &&
    (validSourceDate(value) || (field === "occurred_at" && isOccurrencePeriod(value)))
  );
}

const sentenceBoundaries = new Intl.Segmenter(undefined, { granularity: "sentence" });

function workspaceDateEvidence(
  excerpt: string,
  statement: string,
  selectedClause?: string,
  calendar?: CalendarWords,
  tag?: PhraseTagger,
) {
  const source = dateMentions(excerpt, calendar);
  const body = dateMentions(statement, calendar);
  const assertion = eventWords(statement, body);
  const sentences = sentenceBoundaries.segment(excerpt);
  const claimSentences = sentenceBoundaries.segment(statement);
  function anchor(
    text: string,
    dates: DateMention[],
    date: DateMention,
    start: number,
    end: number,
  ) {
    const before = eventText(text, dates, start, date.start)
      .split(/[;\r\n|]/u)
      .at(-1)!;
    const after = eventText(text, dates, date.end, end).split(/[;\r\n|]/u, 1)[0]!;
    return {
      event: words(before + " " + after),
      prefix: words(before),
      followsComma: before.trimEnd().endsWith(","),
    };
  }
  function aligned(date: DateMention, stated: DateMention, start: number, end: number) {
    const cited = sentences.containing(date.start)!;
    const claimed = claimSentences.containing(stated.start)!;
    const original = anchor(
      excerpt,
      source,
      date,
      Math.max(start, cited.index),
      Math.min(end, cited.index + cited.segment.length),
    );
    const summary = anchor(
      statement,
      body,
      stated,
      claimed.index,
      claimed.index + claimed.segment.length,
    );
    if (!original.event || original.event !== summary.event || date.relation !== stated.relation) {
      return false;
    }
    if (original.prefix === summary.prefix && original.followsComma === summary.followsComma) {
      return true;
    }
    const parsed = tag?.(original.event);
    return parsed?.match("#Verb+").length === 1 && !parsed.has("#Verb * #Conjunction");
  }
  const onlyDate = source.length === 1 ? source[0] : undefined;
  const clause =
    onlyDate &&
    selectedClause === excerpt.slice(onlyDate.start, onlyDate.end) &&
    body.length === 1 &&
    onlyDate.relation === body[0]!.relation &&
    onlyDate.role === body[0]!.role &&
    words(excerpt.slice(0, onlyDate.start)) === words(statement.slice(0, body[0]!.start)) &&
    words(excerpt.slice(onlyDate.end)) === words(statement.slice(body[0]!.end)) &&
    aligned(onlyDate, body[0]!, 0, excerpt.length)
      ? excerpt
      : selectedClause;
  const literalEvent =
    assertion && (" " + words(clause ?? excerpt) + " ").includes(" " + assertion + " ");
  const separator = String.raw`[\s,.;:!?|]`;
  const eventPattern = assertion
    .split(" ")
    .map(escapeRegExp)
    .join(separator + "+");
  const sourceAssertion = new RegExp(`(?<=^|${separator})${eventPattern}(?=$|${separator})`, "gu");
  function binds(side: string, dateFirst: boolean) {
    const text = side.normalize("NFKC").toLowerCase();
    for (const match of text.matchAll(sourceAssertion)) {
      const between = dateFirst
        ? text.slice(0, match.index)
        : text.slice(match.index + match[0].length);
      const modifier = words(between);
      if (!modifier) {
        return true;
      }
      if (/[;\r\n|]/u.test(between) || dateMentions(between, calendar).length) {
        continue;
      }
      const parsed = tag?.(modifier);
      if (
        parsed &&
        !parsed.has("(#Negative|#Condition|#Modal|#Superlative|#Comparative)") &&
        !parsed.has("^(#Adverb|#Conjunction|#Preposition)+$") &&
        !parsed.has("#Noun * #Verb") &&
        !parsed.has("^(#Conjunction|#Adverb) * #Verb")
      ) {
        return true;
      }
    }
    return false;
  }
  const spans: { start: number; end: number }[] = [];
  if (clause) {
    for (let i = excerpt.indexOf(clause); i >= 0; i = excerpt.indexOf(clause, i + clause.length)) {
      spans.push({ start: i, end: i + clause.length });
    }
  } else {
    for (const { index, segment } of sentences) {
      spans.push({ start: index, end: index + segment.length });
    }
  }
  const first = spans[0];
  function supportsParaphrase() {
    if (!first || !tag) {
      return false;
    }
    const { index, segment } = sentences.containing(first.start)!;
    const end = index + segment.length;
    const cited = tag(eventText(excerpt, source, first.start, first.end));
    if (first.end > end || cited.has("#Verb * #Noun * #Verb")) {
      return false;
    }
    const nouns = (text: ReturnType<PhraseTagger>) =>
      words(text.match("#Noun").not("(#Pronoun|#Possessive|#Date)").text())
        .split(" ")
        .filter(Boolean);
    const claimWords = new Set(assertion.split(" "));
    if (!nouns(cited).some((term) => claimWords.has(term))) {
      return false;
    }
    const passage = new Set(eventWords(excerpt, source).split(" "));
    const selected = new Set(eventWords(excerpt, source, index, end).split(" "));
    return nouns(tag(eventText(statement, body))).every(
      (term) => !passage.has(term) || selected.has(term),
    );
  }
  const paraphrase = clause && !literalEvent ? supportsParaphrase() : undefined;
  function supports(
    value: string,
    field: ClaimDateField,
    selectedRole: boolean,
    stated: readonly DateMention[],
  ): boolean | "need-clause" {
    const relevant = source.filter(
      (date) =>
        (date.role === undefined ? selectedRole || field === "occurred_at" : date.role === field) &&
        supportsValue(date.value, value),
    );
    if (!relevant.length || !assertion) {
      return false;
    }
    if (clause && !spans.length) {
      return "need-clause";
    }
    let missingEvent = false;
    let matched = false;
    for (const { start, end } of spans) {
      const local = relevant.filter((d) => start <= d.start && d.end <= end);
      if (!local.length) {
        if (clause) {
          return false;
        }
        continue;
      }
      const event = eventWords(excerpt, source, start, end);
      if (!event) {
        missingEvent = true;
        continue;
      }
      if (
        event === assertion &&
        ((field === "occurred_at" && tag?.(event).has("#Negative")) ||
          !stated.every((mention) => local.some((date) => aligned(date, mention, start, end))))
      ) {
        if (clause) {
          return false;
        }
        continue;
      }
      const bound =
        paraphrase ??
        (event === assertion ||
          local.some((date) => {
            const sentence = sentences.containing(date.start)!;
            return (
              binds(excerpt.slice(Math.max(start, sentence.index), date.start), false) ||
              binds(
                excerpt.slice(date.end, Math.min(end, sentence.index + sentence.segment.length)),
                true,
              )
            );
          }));
      if (bound) {
        matched = true;
      } else if (clause) {
        return false;
      }
    }
    if (matched && !(clause && missingEvent)) {
      return true;
    }
    return missingEvent || (!clause && !literalEvent) ? "need-clause" : false;
  }
  const quoted =
    clause && first ? source.filter((d) => d.start >= first.start && d.end <= first.end) : [];
  return { body, quoted, supports, clause: paraphrase === false ? excerpt : clause };
}

export function importClaimDates<
  T extends Partial<Record<ClaimDateField | "kind" | "text" | "owner" | "date_clause", unknown>>,
>(item: T, excerpt?: string, calendar?: CalendarWords, tag?: PhraseTagger) {
  let result: T | undefined;
  const clause =
    typeof item.date_clause === "string" && item.date_clause.trim() ? item.date_clause : undefined;
  if (
    (clause === undefined && item.date_clause !== undefined) ||
    (item.owner !== undefined && item.kind !== "commitment")
  ) {
    result = { ...item };
    if (!clause) {
      delete result.date_clause;
    }
    if (item.kind !== "commitment") {
      delete result.owner;
    }
  }
  const text = typeof item.text === "string" ? item.text : "";
  const evidence =
    excerpt === undefined ? undefined : workspaceDateEvidence(excerpt, text, clause, calendar, tag);
  let needsClause = Boolean(clause && excerpt !== undefined && !excerpt.includes(clause));
  let unresolvedDate = false;
  let usedClause = false;
  const submitted = dateFields.flatMap((field) => {
    const value = item[field];
    return validClaimDate(field, value, item.kind) ? [{ field, value }] : [];
  });
  const roleOf = (date: DateMention) =>
    date.role ??
    submitted.find(({ value }) => compatibleSummaryDate(date.value, value))?.field ??
    "occurred_at";
  for (const field of dateFields) {
    const stated = evidence?.body.filter((d) => roleOf(d) === field) ?? [];
    const dates = clause ? (evidence?.quoted.filter((d) => roleOf(d) === field) ?? []) : stated;
    const supplied = submitted.find((proposal) => proposal.field === field);
    const inferred =
      field !== "occurred_at" && item[field] === undefined && dates.length === 1
        ? dates[0]?.value
        : undefined;
    const value =
      supplied?.value ?? (validClaimDate(field, inferred, item.kind) ? inferred : undefined);
    if (value !== undefined && stated.every((date) => compatibleSummaryDate(date.value, value))) {
      const supported = evidence?.supports(value, field, supplied !== undefined, stated) ?? true;
      if (supported === true) {
        usedClause ||= clause !== undefined;
        if (item[field] === undefined) {
          result = { ...(result ?? item), [field]: value };
        }
        continue;
      }
      needsClause ||= supported === "need-clause";
    }
    if (item[field] !== undefined && (excerpt !== undefined || typeof item[field] !== "string")) {
      unresolvedDate ||= typeof item[field] === "string";
      result ??= { ...item };
      delete result[field];
    }
  }
  let unsupportedTextDate: { value: string; wording?: string } | undefined;
  if (evidence && excerpt !== undefined && !excerpt.includes(text)) {
    for (const date of evidence.body) {
      const field = roleOf(date);
      const support = evidence.supports(
        date.value,
        field,
        submitted.some((proposal) => proposal.field === field),
        [date],
      );
      if (support === false) {
        const withoutDate = (
          text.slice(0, date.start).trimEnd() +
          " " +
          text.slice(date.end).trimStart()
        ).replace(/^[\s.,;:!?]+|[\s.,;:!?]+$/gu, "");
        unsupportedTextDate = { value: date.value };
        if (withoutDate && excerpt.includes(withoutDate)) {
          unsupportedTextDate.wording = withoutDate;
        }
        break;
      }
      needsClause ||= support === "need-clause";
    }
  }
  unresolvedDate ||= Boolean(
    excerpt !== undefined &&
    (clause || item.kind === "event") &&
    !dateFields.some((field) => (result ?? item)[field] !== undefined),
  );
  return {
    item: result ?? item,
    unresolvedDate,
    needsClause: needsClause || unsupportedTextDate !== undefined,
    unsupportedTextDate,
    clause: usedClause || unresolvedDate ? (evidence?.clause ?? clause) : undefined,
  };
}
const timestampHint =
  "Use a UTC timestamp stated in the source. Omit this field if that timestamp is unknown.";
const sourceTimestamp = Type.Optional(Type.String({ description: timestampHint }));
const importItem = Type.Object(
  {
    ...claim.properties,
    occurred_at: Type.Optional(
      Type.String({
        description:
          occurrenceRoleHint +
          " Keep the source’s stated precision and leave a time without a date in the claim text.",
      }),
    ),
    valid_from: sourceTimestamp,
    expires_at: sourceTimestamp,
    kind: Type.Enum([...claim.properties.kind.anyOf.map((choice) => choice.const), "skip"], {
      type: "string",
    }),
    text: Type.With(claim.properties.text, {
      pattern: "\\S",
      description: "The supported claim, or a specific reason for skipping this detail.",
    }),
  },
  ObjectOptions(claim),
);
export type MemoryImportItem = Static<typeof importItem>;
const selectedResult = Type.Object(
  {
    excerpt: Type.String({
      description: "Verbatim passage from the selected workspace file.",
    }),
    items: Type.Array(importItem, ArrayOptions(items)),
    noDurableFacts: Type.Optional(Type.Null()),
  },
  { additionalProperties: false },
);
export const SelectedMemoryImportProgressInput = Type.Object(
  {
    operation: Type.Enum(["check", "save", "complete", "import"], { type: "string" }),
    file: Type.Object(
      {
        path: Type.String({ pattern: `^(?:workspace|lancedb)$|${MEMORY_IMPORT_PATH_PATTERN}` }),
        sha256: unusedImportField,
        row: unusedImportField,
      },
      { additionalProperties: false },
    ),
    readReceipt: Type.Optional(Type.String()),
    result: Type.Optional(selectedResult),
    cursor: Type.Optional(cursor),
    files: fileList,
    row: unusedImportField,
  },
  {
    additionalProperties: false,
    description:
      "Use the listed path for workspace writes. Knowledge verifies the file contents. Import copies this agent’s saved memories from lancedb without supplying row text or claims.",
  },
);

export const DirectMemoryImportProgressInput = Type.Union([
  MemoryImportProgressInput,
  SelectedMemoryImportProgressInput,
]);
const checkedSource = Type.Object(
  {
    path: MemoryImportPath,
    sha256: Type.Optional(hash),
  },
  { additionalProperties: false },
);
export type CheckedMemorySource = Static<typeof checkedSource>;
export type LanceDbMemorySource = {
  textSha256: string;
  path: string;
  sha256: string;
  text: string;
  createdAt: number;
  category: string;
};
export const MemoryImportProgressOutput = Type.Object({
  files: Type.Optional(Type.Array(checkedSource, { maxItems: MEMORY_IMPORT_CHECK_LIMIT })),
  completed: Type.Array(Type.Union([MemoryImportPath, Type.Literal("lancedb")]), {
    maxItems: MEMORY_IMPORT_CHECK_LIMIT,
  }),
  nextAction: Type.Optional(Type.String()),
  excerpt: Type.Optional(RememberInput.properties.excerpt),
  nextCall: Type.Optional(
    Type.Object(
      {
        operation: Type.Literal("complete"),
        file: Type.Pick(file, ["path"]),
        result: learning,
      },
      { additionalProperties: false },
    ),
  ),
  saved: Type.Optional(Type.Integer({ minimum: 0 })),
  alreadyKnown: Type.Optional(Type.Integer({ minimum: 0 })),
  noDurableFacts: Type.Optional(reviewed.properties.noDurableFacts),
  unchanged: Type.Optional(Type.Literal(true)),
  nextCursor: Type.Optional(cursor),
  lanceDbStatus: Type.Optional(
    Type.Union([Type.Literal("unavailable"), Type.Literal("failed"), lanceDbRecovery]),
  ),
});

export type LanceDbImportStatus = Static<typeof MemoryImportProgressOutput>["lanceDbStatus"];

export { MemoryImportPath };
