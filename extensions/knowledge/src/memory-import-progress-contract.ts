import { ArrayOptions, ObjectOptions, Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { isOccurrencePeriod } from "./claim-occurrence.js";
import { RememberInput } from "./remember-contract.js";
import { validSourceDate } from "./temporal.js";

const workspacePathPattern = "^(?:MEMORY\\.md|DREAMS\\.md|memory/[0-9]{4}-[0-9]{2}-[0-9]{2}\\.md)$";
const MemoryImportPath = Type.String({ pattern: workspacePathPattern });
const rowPath = Type.String({ pattern: "^lancedb:" });
const source = Type.String({ pattern: `${workspacePathPattern}|^lancedb:` });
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
const passageNumber = Type.String({ pattern: "^#[1-9][0-9]*$" });
const claim = items.items;
export type MemoryImportClaim = Static<typeof claim>;
export function importClaimOccurrence(
  { occurred_at, ...fields }: MemoryImportClaim,
  savedAt?: string,
): MemoryImportClaim {
  const date = occurred_at === undefined ? savedAt : occurred_at;
  return date && (validSourceDate(date) || isOccurrencePeriod(date))
    ? { ...fields, occurred_at: date }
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
      description: "Verbatim workspace passage or displayed saved-row passage number.",
    }),
    items: Type.Array(importItem, ArrayOptions(items)),
    noDurableFacts: Type.Optional(Type.Null()),
  },
  { additionalProperties: false },
);
export const SelectedMemoryImportProgressInput = Type.Object(
  {
    operation: Type.Enum(["check", "save", "complete"], { type: "string" }),
    file: Type.Object(
      {
        path: Type.String({ pattern: `^(?:workspace|lancedb)$|${workspacePathPattern}|^lancedb:` }),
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
      "Check a selected source or list the workspace or lancedb inventory. Save or complete one displayed file with result.excerpt and result.items. Each item is a supported claim or a reason to skip that detail.",
  },
);

export const DirectMemoryImportProgressInput = Type.Union([
  MemoryImportProgressInput,
  SelectedMemoryImportProgressInput,
]);
const checkedSource = Type.Object(
  {
    path: source,
    sha256: Type.Optional(hash),
  },
  { additionalProperties: false },
);
export type CheckedMemorySource = Static<typeof checkedSource> & { text?: string };
export type LanceDbMemorySource = Required<CheckedMemorySource> & {
  createdAt: number;
  category: string;
};
export const MemoryImportProgressOutput = Type.Object({
  files: Type.Optional(Type.Array(checkedSource, { maxItems: MEMORY_IMPORT_CHECK_LIMIT })),
  completed: Type.Array(source, { maxItems: MEMORY_IMPORT_CHECK_LIMIT }),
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
  source: Type.Optional(
    Type.Object({ path: rowPath, passage: passageNumber, text: Type.String() }),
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
