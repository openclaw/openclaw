import { MEMORY_IMPORT_PATH_PATTERN } from "openclaw/plugin-sdk/memory-host-markdown";
import { Type, type Static } from "typebox";
import { RememberInput, RememberItem } from "./remember-contract.js";

const MemoryImportPath = Type.String({ pattern: MEMORY_IMPORT_PATH_PATTERN });
const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
export const MEMORY_IMPORT_CHECK_LIMIT = 100;
const relativeDate = Type.Object(
  {
    quote: Type.String({
      minLength: 1,
      maxLength: 4000,
      description:
        "Verbatim phrase in excerpt tying this claim to its relative date. Quote only the relevant event, without surrounding calendar dates or other events.",
    }),
    expression: Type.String({
      minLength: 1,
      maxLength: 500,
      description: "Exact relative date expression within quote, in the source language.",
    }),
  },
  { additionalProperties: false },
);
const learning = Type.Object(
  {
    excerpt: RememberInput.properties.excerpt,
    items: {
      ...RememberInput.properties.items,
      items: Type.Object(
        {
          ...RememberItem.properties,
          sourceRelativeDates: Type.Optional(
            Type.Object(
              {
                occurred_at: Type.Optional(relativeDate),
                due_at: Type.Optional(relativeDate),
                valid_from: Type.Optional(relativeDate),
                expires_at: Type.Optional(relativeDate),
              },
              {
                additionalProperties: false,
                description:
                  "For dates resolved from relative expressions, supply evidence for each affected date field. Resolve against the daily note filename date, never the import date. Quote any stated time and time zone; do not invent either. Only occurred_at supports year/month precision. due_at is for commitments and requires a calendar day or offset timestamp; put resolved month/year-only deadlines in the claim text, retain the original excerpt, and omit due_at and sourceRelativeDates.due_at rather than moving the deadline to occurred_at. valid_from and expires_at require supported UTC timestamps; omit them when only a day is known. Do not date undated facts or use a relative expression about a different event.",
              },
            ),
          ),
        },
        { additionalProperties: false },
      ),
    },
  },
  { additionalProperties: false },
);
export type MemoryImportLearning = Static<typeof learning>;
const reviewed = Type.Object(
  { noDurableFacts: Type.String({ minLength: 1, maxLength: 500 }) },
  { additionalProperties: false },
);
const file = Type.Object(
  { path: MemoryImportPath, sha256: Type.Optional(hash) },
  { additionalProperties: false },
);
export const MemoryImportProgressInput = Type.Union([
  Type.Object(
    {
      operation: Type.Literal("check"),
      files: Type.Optional(Type.Array(file, { maxItems: MEMORY_IMPORT_CHECK_LIMIT })),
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
export const SavedMemoryImportInput = Type.Union([
  ...MemoryImportProgressInput.anyOf,
  Type.Object({ operation: Type.Literal("import_lancedb") }, { additionalProperties: false }),
]);

const lanceDbRecovery = Type.Union([
  Type.Literal("migration-required"),
  Type.Literal("plugin-required"),
  Type.Literal("source-changed"),
]);
export const LanceDbImportRecovery = Type.Object({ lanceDbStatus: lanceDbRecovery });
export const LanceDbImportPage = Type.Object({
  entries: Type.Array(
    Type.Object({
      id: Type.String({ minLength: 1 }),
      text: Type.String({ minLength: 1 }),
      createdAt: Type.Number(),
      category: Type.String(),
    }),
  ),
  nextCursor: Type.Optional(Type.String({ minLength: 1 })),
});

export const MemoryImportProgressOutput = Type.Object({
  files: Type.Optional(Type.Array(file, { maxItems: MEMORY_IMPORT_CHECK_LIMIT })),
  completed: Type.Array(Type.Union([MemoryImportPath, Type.Literal("lancedb")]), {
    maxItems: MEMORY_IMPORT_CHECK_LIMIT,
  }),
  lanceDbStatus: Type.Optional(
    Type.Union([
      Type.Literal("unavailable"),
      Type.Literal("failed"),
      Type.Literal("incomplete"),
      lanceDbRecovery,
    ]),
  ),
  nextAction: Type.Optional(Type.String()),
  saved: Type.Optional(Type.Integer({ minimum: 0 })),
  alreadyKnown: Type.Optional(Type.Integer({ minimum: 0 })),
  unresolvedDate: Type.Optional(Type.Literal(true)),
  noDurableFacts: Type.Optional(reviewed.properties.noDurableFacts),
  unchanged: Type.Optional(Type.Literal(true)),
  nextCursor: Type.Optional(MemoryImportPath),
});

export { MemoryImportPath };
