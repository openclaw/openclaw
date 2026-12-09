import { ArrayOptions, ObjectOptions, Type, type Static } from "typebox";
import { RememberInput } from "./remember-contract.js";

const MemoryImportPath = Type.String({
  pattern: "^(?:MEMORY\\.md|DREAMS\\.md|memory/[0-9]{4}-[0-9]{2}-[0-9]{2}\\.md)$",
});
const uuid = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const rowPath = Type.String({ pattern: `^lancedb:${uuid}$` });
const rowFile = Type.Object(
  { path: rowPath, passage: Type.Optional(Type.Integer({ minimum: 1 })) },
  { additionalProperties: false },
);
const rowReference = Type.Union([rowPath, rowFile]);
const source = Type.Union([MemoryImportPath, rowPath]);
const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
export const MEMORY_IMPORT_CHECK_LIMIT = 100;
const cursor = Type.String({ pattern: `^${uuid}$` });
const rememberedItems = RememberInput.properties.items;
// The Scribe supplies source-specific instructions. Share the writer's constraints
// without repeating its conversation-tool prose in each import operation.
const claimItem = rememberedItems.items;
const fields = claimItem.properties;
const constraintsOnly = { description: undefined };
const items = Type.Array(
  Type.Object(
    {
      ...fields,
      kind: Type.Enum(
        fields.kind.anyOf.map((choice) => choice.const),
        { type: "string" },
      ),
      text: Type.With(fields.text, constraintsOnly),
      subject: Type.With(fields.subject, constraintsOnly),
      about: Type.With(fields.about, constraintsOnly),
      infer_subject: Type.With(fields.infer_subject, constraintsOnly),
      origin: Type.With(fields.origin, constraintsOnly),
    },
    ObjectOptions(claimItem),
  ),
  ArrayOptions(rememberedItems),
);
const learning = Type.Object(
  {
    excerpt: Type.String({
      ...RememberInput.properties.excerpt,
      description: "Quote this source verbatim.",
    }),
    items,
  },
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
      text: Type.String(),
      createdAt: Type.Number(),
      category: Type.String(),
    }),
  ),
  nextCursor: Type.Optional(cursor),
});

const check = Type.Object(
  {
    operation: Type.Literal("check"),
    files: Type.Optional(Type.Array(file, { maxItems: MEMORY_IMPORT_CHECK_LIMIT })),
    cursor: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
const lanceDb = Type.Object(
  { operation: Type.Literal("lancedb"), cursor: Type.Optional(cursor) },
  { additionalProperties: false },
);
const complete = Type.Object(
  {
    operation: Type.Literal("complete"),
    file: Type.Required(file),
    result: Type.Optional(Type.Union([learning, reviewed])),
  },
  { additionalProperties: false },
);
const save = Type.Object(
  {
    operation: Type.Literal("save"),
    file,
    result: learning,
  },
  { additionalProperties: false },
);

const publishRow = Type.Object(
  {
    operation: Type.Enum(["save", "complete"], { type: "string" }),
    row: rowReference,
    items,
  },
  { additionalProperties: false },
);

const reviewRow = Type.Object(
  { operation: Type.Literal("complete"), row: rowReference, ...reviewed.properties },
  { additionalProperties: false },
);

export const MemoryImportProgressInput = Type.Union([
  check,
  lanceDb,
  complete,
  save,
  publishRow,
  reviewRow,
]);
export const SelectedMemoryImportProgressInput = Type.Union([
  check,
  lanceDb,
  Type.Required(complete),
  save,
  publishRow,
  reviewRow,
  // Dreaming publishes its inferences before checkpointing the diary.
  Type.Object(
    {
      operation: Type.Literal("complete"),
      file: Type.Object(
        { path: Type.Literal("DREAMS.md"), sha256: hash },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
]);
const checkedSource = Type.Object(
  {
    path: source,
    sha256: Type.Optional(hash),
    text: Type.Optional(Type.String()),
    passages: Type.Optional(Type.Array(Type.String())),
    createdAt: Type.Optional(Type.Number()),
    category: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type CheckedMemorySource = Static<typeof checkedSource>;
export type LanceDbMemorySource = Required<Omit<CheckedMemorySource, "passages">>;
export const MemoryImportProgressOutput = Type.Object({
  files: Type.Optional(Type.Array(checkedSource, { maxItems: MEMORY_IMPORT_CHECK_LIMIT })),
  completed: Type.Array(source, { maxItems: MEMORY_IMPORT_CHECK_LIMIT }),
  nextAction: Type.Optional(Type.String()),
  saved: Type.Optional(Type.Integer({ minimum: 0 })),
  alreadyKnown: Type.Optional(Type.Integer({ minimum: 0 })),
  noDurableFacts: Type.Optional(reviewed.properties.noDurableFacts),
  unchanged: Type.Optional(Type.Literal(true)),
  nextCursor: Type.Optional(Type.Union([cursor, MemoryImportPath])),
  lanceDbStatus: Type.Optional(
    Type.Union([Type.Literal("unavailable"), Type.Literal("failed"), lanceDbRecovery]),
  ),
});

export type LanceDbImportStatus = Static<typeof MemoryImportProgressOutput>["lanceDbStatus"];

export { MemoryImportPath };
