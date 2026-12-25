import { Type, type Static, type TSchema } from "typebox";
import { RememberInput, RememberItem } from "./remember-contract.js";

const MemoryImportPath = Type.String({ minLength: 1, maxLength: 4096 });
const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
export const MEMORY_IMPORT_CHECK_LIMIT = 100;
export const relativeDate = Type.Object(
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
const learning = Type.Object(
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
          text: withoutDescription(RememberItem.properties.text),
          infer_subject: Type.Optional(withoutDescription(RememberItem.properties.infer_subject)),
          sourceRelativeDates: Type.Optional(
            Type.Record(
              Type.String({ pattern: "^(occurred_at|due_at|valid_from|expires_at)$" }),
              relativeDate,
              {
                additionalProperties: false,
                description:
                  "Per-field source evidence: quote the event and its exact relative expression; resolve against the filename date.",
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
const noteImportOperations = [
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
] as const;
export const MemoryImportProgressInput = Type.Union([
  ...noteImportOperations,
  Type.Object({ operation: Type.Literal("import_history") }, { additionalProperties: false }),
]);
export const SavedMemoryImportInput = Type.Union([
  ...noteImportOperations,
  Type.Object(
    { operation: Type.Enum(["import_history", "import_lancedb"] as const, { type: "string" }) },
    { additionalProperties: false },
  ),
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
