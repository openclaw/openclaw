import { ArrayOptions, ObjectOptions, Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { isOccurrencePeriod } from "./claim-occurrence.js";
import { RememberInput } from "./remember-contract.js";
import { sameTemporalDate } from "./temporal-query.js";
import { validSourceDate } from "./temporal.js";

const workspacePathPattern = "^(?:MEMORY\\.md|DREAMS\\.md|memory/[0-9]{4}-[0-9]{2}-[0-9]{2}\\.md)$";
const MemoryImportPath = Type.String({ pattern: workspacePathPattern });

const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
export const MEMORY_IMPORT_CHECK_LIMIT = 100;
const cursor = Type.String();
const learning = Type.Pick(RememberInput, ["excerpt", "items"], { additionalProperties: false });
const items = learning.properties.items;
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
      text: Type.String(),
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
const retiredRow = Type.Optional(Type.Null());
const claim = items.items;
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
const months = monthWords.map((name) => name.slice(0, 3) + "(?:" + name.slice(3) + ")?").join("|");
const writtenDate = new RegExp(
  `\\b(?:(\\d{1,2})(?:st|nd|rd|th)?\\s+(${months})|(${months})\\.?\\s+(?:(\\d{1,2})(?:st|nd|rd|th)?[,]?\\s+)?)\\s*(\\d{4})\\b`,
  "gi",
);

function citedOccurrence(value: string, excerpt: string, statement: string): boolean {
  if (!isOccurrencePeriod(value) && !validSourceDate(value)) {
    return false;
  }
  const sentences = [
    ...new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(excerpt),
  ].map((part) => part.segment);
  const citation =
    sentences.length === 1
      ? excerpt
      : (sentences.find((sentence) => sentence.includes(statement)) ??
        (excerpt.includes(statement) ? statement : ""));

  const dates = new Set<string>();
  for (const match of citation.matchAll(
    /(?<![\p{L}\p{N}_-])\d{4}(?:-\d{2}(?:-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?)?)?(?![\p{L}\p{N}_-])/gu,
  )) {
    dates.add(match[0]);
  }
  for (const match of citation.matchAll(writtenDate)) {
    const word = match[2] ?? match[3],
      year = match[5];
    if (!word || !year) {
      continue;
    }
    const month = monthWords.findIndex((name) => name.toLowerCase().startsWith(word.toLowerCase()));
    const period = `${year}-${String(month + 1).padStart(2, "0")}`;
    dates.delete(year);
    const day = match[1] ?? match[4];
    dates.add(day ? `${period}-${day.padStart(2, "0")}` : period);
  }
  return (
    dates.size > 0 &&
    [...dates].every(
      (date) =>
        (validSourceDate(date) || isOccurrencePeriod(date)) &&
        (date === value ||
          (value.length <= 10 &&
            date.startsWith(value) &&
            /^[-T]/.test(date.slice(value.length))) ||
          (value.length > 10 && date.length > 10 && sameTemporalDate(date, value))),
    )
  );
}

export function importClaimOccurrence(
  { occurred_at, ...fields }: MemoryImportClaim,
  excerpt: string,
): MemoryImportClaim {
  return typeof occurred_at === "string" && citedOccurrence(occurred_at, excerpt, fields.text)
    ? { ...fields, occurred_at }
    : fields;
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
export function memoryImportDateCorrection(
  outcomes: readonly MemoryImportItem[],
): string | undefined {
  for (const [index, item] of outcomes.entries()) {
    for (const field of ["valid_from", "expires_at"] as const) {
      if (item[field] !== undefined && !Check(claim.properties[field], item[field])) {
        return `Check result.items[${index}].${field}. ${timestampHint} Retry the same source with its supporting passage.`;
      }
    }
  }
  return undefined;
}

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
        sha256: Type.Optional(hash),
        row: retiredRow,
      },
      { additionalProperties: false },
    ),
    result: Type.Optional(selectedResult),
    cursor: Type.Optional(cursor),
    files: fileList,
    row: retiredRow,
  },
  {
    additionalProperties: false,
    description:
      "Check, save or complete a selected workspace file. Import copies this agent’s saved memories from lancedb without supplying row text or claims.",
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
  completed: Type.Array(MemoryImportPath, { maxItems: MEMORY_IMPORT_CHECK_LIMIT }),
  nextAction: Type.Optional(Type.String()),
  nextCall: Type.Optional(
    Type.Object(
      {
        operation: Type.Literal("complete"),
        file: Type.Object({ path: MemoryImportPath, sha256: hash }),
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
