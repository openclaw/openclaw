import { ArrayOptions, ObjectOptions, Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { isOccurrencePeriod } from "./claim-occurrence.js";
import { RememberInput } from "./remember-contract.js";
import { sameTemporalDate } from "./temporal-query.js";
import { validSourceDate } from "./temporal.js";

const workspacePathPattern =
  "^(?:MEMORY\\.md|DREAMS\\.md|memory/[0-9]{4}-[0-9]{2}-[0-9]{2}(?:-[a-z0-9]+)*\\.md)$";
const MemoryImportPath = Type.String({ pattern: workspacePathPattern });

const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
export const MEMORY_IMPORT_CHECK_LIMIT = 100;
const cursor = Type.String();
const rememberItems = RememberInput.properties.items;
const claim = Type.Object(
  {
    ...rememberItems.items.properties,
    date_clause: Type.Optional(
      Type.String({
        minLength: 1,
        description:
          "Copy the whole clause from the excerpt: what happened, its date and any deadline or validity wording. A date phrase alone is incomplete.",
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
const datePattern =
  String.raw`(?<![\p{L}\p{N}_-])(?:(?<qualifier>in the year|the year|year|as of|on|in|at|during|since|before|after|until|from|by)\s+)?` +
  String.raw`(?:(?<iso>\d{4}-\d{2}(?:-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?)?)|` +
  String.raw`(?:(?<dayFirst>\d{1,2})(?:st|nd|rd|th)?\s+(?<monthLast>${monthName})\.?|(?<monthFirst>${monthName})\.?(?:\s+(?<dayLast>\d{1,2})(?:st|nd|rd|th)?,?)?)\s+(?<calendarYear>\d{4})|(?<year>\d{4}))(?![\p{L}\p{N}_-])`;

const dateFields = ["occurred_at", "due_at", "valid_from", "expires_at"] as const;
type ClaimDateField = (typeof dateFields)[number];
const dateRoles = {
  due_at: /\b(?:by|due(?:[ _]date)?(?:\s+(?:is|on|at|by))?|deadline(?:\s+(?:is|on|at))?)[\s:=]*$/iu,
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

function datedAssertion(
  text: string,
  occurrence: string,
  field: ClaimDateField,
  { start = 0, end = text.length, summary = false } = {},
) {
  let matched = false;
  let conflict = false;
  let offset = start;
  const words: string[] = [];
  const dates = new RegExp(datePattern, "giu");
  dates.lastIndex = start;
  for (const match of text.matchAll(dates)) {
    if (match.index >= end) {
      break;
    }
    const g = match.groups;
    if (!g || match.index + match[0].length > end) {
      continue;
    }
    const prefix = text.slice(0, match.index) + (g.qualifier ?? "");
    const roleCue = field === "occurred_at" ? undefined : dateRoles[field].exec(prefix);
    if (
      field === "occurred_at"
        ? Object.values(dateRoles).some((role) => role.test(prefix))
        : !roleCue
    ) {
      continue;
    }
    let date = g.iso;
    const name = (g.monthFirst ?? g.monthLast)?.toLowerCase();
    if (g.calendarYear && name) {
      const month = monthWords.findIndex((word) => word.toLowerCase().startsWith(name)) + 1;
      const day = g.dayFirst ?? g.dayLast;
      date =
        g.calendarYear +
        "-" +
        String(month).padStart(2, "0") +
        (day ? "-" + day.padStart(2, "0") : "");
    } else if (!date && g.qualifier && !["on", "at"].includes(g.qualifier.toLowerCase())) {
      date = g.year;
    }
    if (!date) {
      continue;
    }
    const supports =
      (isOccurrencePeriod(date) || validSourceDate(date)) &&
      (date === occurrence ||
        isLessPreciseDate(occurrence, date) ||
        (summary && isLessPreciseDate(date, occurrence)) ||
        (date.length > 10 && occurrence.length > 10 && sameTemporalDate(date, occurrence)));
    if (!supports) {
      conflict = true;
      continue;
    }
    matched = true;
    words.push(text.slice(offset, Math.max(offset, roleCue?.index ?? match.index)));
    offset = match.index + match[0].length;
  }
  words.push(text.slice(offset, end));
  const assertion = words
    .join(" ")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/(?<!\S)\||\|(?!\S)/gu, " ")
    .replace(/[\s,.;:!?]+/gu, " ")
    .trim();
  return { assertion, matched, conflict };
}

function citedDate(
  value: string,
  excerpt: string,
  statement: string,
  field: ClaimDateField,
  clause?: string,
): boolean | "need-clause" {
  if (!isOccurrencePeriod(value) && !validSourceDate(value)) {
    return false;
  }
  const claimDate = datedAssertion(statement, value, field, { summary: true });
  if (claimDate.conflict) {
    return false;
  }
  const witnessText =
    clause ?? (claimDate.matched && excerpt.includes(statement) ? statement : undefined);
  if (witnessText !== undefined) {
    let start = excerpt.indexOf(witnessText);
    if (start < 0 || !witnessText.trim()) {
      return false;
    }
    do {
      const witness = datedAssertion(excerpt, value, field, {
        start,
        end: start + witnessText.length,
      });
      if (!witness.matched || witness.conflict) {
        return false;
      }
      if (!/[\p{L}\p{N}]/u.test(witness.assertion)) {
        return "need-clause";
      }
      start = excerpt.indexOf(witnessText, start + witnessText.length);
    } while (start >= 0);
    return true;
  }
  if (!claimDate.assertion) {
    return false;
  }
  const supports = (quote: string) => {
    const source = datedAssertion(quote, value, field);
    return source.matched && !source.conflict && source.assertion === claimDate.assertion;
  };
  if (supports(excerpt)) {
    return true;
  }
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(
    excerpt,
  )) {
    if (segment !== excerpt && supports(segment)) {
      return true;
    }
  }
  return !excerpt.includes(statement) && datedAssertion(excerpt, value, field).matched
    ? "need-clause"
    : false;
}

export function importClaimDates<
  T extends Partial<Record<ClaimDateField | "kind" | "text" | "owner" | "date_clause", unknown>>,
>(item: T, excerpt?: string) {
  let result: T | undefined;
  let needsClause = false;
  let usedClause = false;
  const clause =
    typeof item.date_clause === "string" && item.date_clause.trim() ? item.date_clause : undefined;
  if (clause === undefined && item.date_clause !== undefined) {
    result = { ...item };
    delete result.date_clause;
  }
  for (const field of dateFields) {
    const value = item[field];
    if (value === undefined) {
      continue;
    }
    if (
      typeof value === "string" &&
      Check(claim.properties[field], value) &&
      (field !== "due_at" || item.kind === "commitment")
    ) {
      const support =
        excerpt === undefined ||
        (typeof item.text === "string" && citedDate(value, excerpt, item.text, field, clause));
      if (support === true) {
        usedClause ||= clause !== undefined;
        continue;
      }
      needsClause ||= support === "need-clause";
    }
    result ??= { ...item };
    delete result[field];
  }
  if (item.owner !== undefined && item.kind !== "commitment") {
    result ??= { ...item };
    delete result.owner;
  }
  return { item: result ?? item, needsClause, clause: usedClause ? clause : undefined };
}
const occurrenceDateHint =
  "Use the source’s stated year, year and month, calendar date or offset timestamp. Omit this field if the source gives no calendar date. Keep any time of day in the claim text.";
const timestampHint =
  "Use a UTC timestamp stated in the source. Omit this field if that timestamp is unknown.";
const sourceTimestamp = Type.Optional(Type.String({ description: timestampHint }));
const importItem = Type.Object(
  {
    ...claim.properties,
    occurred_at: Type.Optional(Type.String({ description: occurrenceDateHint })),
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
        path: Type.String({ pattern: `^(?:workspace|lancedb)$|${workspacePathPattern}` }),
        sha256: unusedImportField,
        row: unusedImportField,
      },
      { additionalProperties: false },
    ),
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
