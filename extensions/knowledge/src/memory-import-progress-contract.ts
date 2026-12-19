import { Type, type Static, type TSchema } from "typebox";
import { RememberInput, RememberItem } from "./remember-contract.js";

const MemoryImportPath = Type.String({ minLength: 1, maxLength: 4096 });
const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
export const MEMORY_IMPORT_CHECK_LIMIT = 100;
const relativeDate = Type.Object(
  {
    quote: Type.String({ minLength: 1, maxLength: 4000 }),
    expression: Type.String({ minLength: 1, maxLength: 500 }),
  },
  { additionalProperties: false },
);
function withoutDescription<T extends TSchema>(schema: T): T {
  const copy = { ...schema };
  Reflect.deleteProperty(copy, "description");
  return copy;
}
export const MemoryImportLearningSchema = Type.Object(
  {
    excerpt: {
      ...RememberInput.properties.excerpt,
      description: "Verbatim continuous passage from the selected file.",
    },
    items: {
      ...withoutDescription(RememberInput.properties.items),
      items: Type.Object(
        {
          ...RememberItem.properties,
          kind: Type.Optional(RememberItem.properties.kind),
          pending: Type.Optional(
            Type.Integer({
              minimum: 1,
              description: "Pending number; original kind and identity apply.",
            }),
          ),
          text: withoutDescription(RememberItem.properties.text),
          infer_subject: Type.Optional(withoutDescription(RememberItem.properties.infer_subject)),
          sourceRelativeDates: Type.Optional(
            Type.Record(
              Type.String({ pattern: "^(occurred_at|due_at|valid_from|expires_at)$" }),
              relativeDate,
              {
                additionalProperties: false,
                description:
                  "Quote the event and exact relative expression; resolve against the source reference date.",
              },
            ),
          ),
        },
        {
          additionalProperties: false,
          anyOf: [{ required: ["kind"] }, { required: ["pending"] }],
        },
      ),
    },
  },
  { additionalProperties: false },
);
export type MemoryImportLearning = Static<typeof MemoryImportLearningSchema>;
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
      operation: Type.Literal("import"),
      instructions: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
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
      file,
      readReceipt: Type.Optional(Type.String()),
      result: Type.Optional(Type.Union([MemoryImportLearningSchema, reviewed])),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      operation: Type.Literal("save"),
      file,
      result: MemoryImportLearningSchema,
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

export const MemoryImportSummarySchema = Type.Object(
  {
    complete: Type.Boolean(),
    read: Type.Integer({ minimum: 0 }),
    saved: Type.Integer({ minimum: 0 }),
    alreadyKnown: Type.Integer({ minimum: 0 }),
    skipped: Type.Integer({ minimum: 0 }),
    unfinished: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);
export type MemoryImportSummary = Static<typeof MemoryImportSummarySchema>;

export const MemoryImportProgressOutput = Type.Object({
  importSummary: Type.Optional(MemoryImportSummarySchema),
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
  pendingDates: Type.Optional(
    Type.Array(
      Type.Object({
        path: MemoryImportPath,
        number: Type.Optional(Type.Integer({ minimum: 1 })),
        text: Type.Optional(RememberItem.properties.text),
      }),
    ),
  ),
  noDurableFacts: Type.Optional(reviewed.properties.noDurableFacts),
  unchanged: Type.Optional(Type.Literal(true)),
  nextCursor: Type.Optional(MemoryImportPath),
});
